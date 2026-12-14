/**
 * A run's events as they happen (server-sent events). The stream resumes by itself from the last
 * event it saw (`Last-Event-ID`) when the API asks it to reconnect or the connection drops, and ends
 * with the run's final event. See the API's run event stream rules.
 *
 * Every connection is closed as soon as the stream stops being read (a final event, an error, or
 * the caller leaving the loop), so an abandoned stream never holds one of the API's stream slots.
 */
import type { components } from '../generated/schema.js';
import { type APIClient, retryDelay, sleep } from './client.js';
import {
  APIConnectionError,
  APIError,
  AtriumError,
  AuthenticationError,
  type FieldError,
  InvalidResponseError,
} from './errors.js';
import { seg } from './path.js';
import type { RequestOptions } from './types.js';

export type RunStreamEvent = components['schemas']['RunStreamEvent'];
type Closed = Extract<RunStreamEvent, { type: 'stream.closed' }>;

/** The events after which a run's stream ends. */
export const FINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled', 'run.interrupted', 'stream.gap']);

/**
 * A failure the API reported in the middle of a stream (an `error` event). The stream's own HTTP
 * status was 200, so `status` is made to fit the error instead: 503 for a code ending in
 * `_unavailable`, 500 for any other.
 */
export class StreamError extends APIError {
  override name = 'StreamError';
}

export interface StreamOptions {
  /** Start after this event id, to pick up where an earlier stream stopped. */
  lastEventId?: string;
  signal?: AbortSignal;
  /**
   * Reconnects allowed in a row without any event arriving in between, after the connection drops
   * or the API asks for one. A connection that delivers an event resets the count. Default 5.
   */
  maxReconnects?: number;
  /** How long to wait for a run that hasn't started yet, in milliseconds. Default 60 000. */
  startWait?: number;
  /**
   * Milliseconds without a single byte (the API sends a heartbeat every 15 s) after which the
   * connection counts as lost and is resumed from the last event. Default 60 000; 0 turns it off.
   * A stream has no total time limit.
   */
  idleTimeout?: number;
  /** Milliseconds to wait before reconnect number `attempt` (0-based) after a connection that gave no event. */
  backoff?: (attempt: number) => number;
}

export interface Frame {
  /** The last event id seen so far (it carries over from earlier events), or `null` before any. */
  id: string | null;
  /** The event's data, or `null` for a frame that only set an id. */
  data: string | null;
}

/** The connection went quiet for longer than the idle timeout. */
class IdleTimeout extends Error {}

/**
 * Splits server-sent event text into frames per the standard: lines end in CRLF, CR or LF (a CRLF
 * split across two chunks is still one line end); comments (heartbeats) are skipped; the last event
 * id persists across events and an `id:` line with no data still updates it.
 */
export class SseParser {
  #buf = '';
  #skipLF = false;
  #data: string[] = [];
  #id: string | null = null;
  #idSet = false;

  feed(text: string): Frame[] {
    const out: Frame[] = [];
    if (this.#skipLF && text) {
      this.#skipLF = false;
      if (text.startsWith('\n')) text = text.slice(1);
    }
    this.#buf += text;
    for (;;) {
      const nl = this.#buf.search(/[\r\n]/);
      if (nl < 0) break;
      const line = this.#buf.slice(0, nl);
      let end = nl + 1;
      if (this.#buf[nl] === '\r') {
        if (this.#buf[nl + 1] === '\n') end += 1;
        else if (end === this.#buf.length) this.#skipLF = true;
      }
      this.#buf = this.#buf.slice(end);
      this.#line(line, out);
    }
    return out;
  }

  #line(line: string, out: Frame[]): void {
    if (line === '') {
      if (this.#data.length) out.push({ id: this.#id, data: this.#data.join('\n') });
      else if (this.#idSet) out.push({ id: this.#id, data: null });
      this.#data = [];
      this.#idSet = false;
    } else if (!line.startsWith(':')) {
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'data') this.#data.push(value);
      else if (field === 'id' && !value.includes('\0')) {
        this.#id = value;
        this.#idSet = true;
      }
    }
  }
}

function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!ms) return reader.read();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new IdleTimeout()), ms);
    reader.read().then(
      (r) => {
        clearTimeout(t);
        resolve(r);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * The frames of a server-sent event body. However the loop ends (done, error, the caller leaving
 * it) the body is cancelled, so the connection is released.
 */
export async function* frames(
  body: ReadableStream<Uint8Array>,
  o: { idleTimeout?: number } = {},
): AsyncGenerator<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  try {
    for (;;) {
      const { value, done } = await readWithin(reader, o.idleTimeout ?? 0);
      if (done) return;
      yield* parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** The status a mid-stream error is given: it fits the error, not the stream's own 200. */
const statusOf = (code: string) => (code.endsWith('_unavailable') ? 503 : 500);

/** A run's event stream. Iterate it; `lastEventId` says where it got to. */
export class RunStream implements AsyncIterable<RunStreamEvent> {
  lastEventId: string | null;

  constructor(
    private readonly client: APIClient,
    readonly runId: string,
    private readonly o: StreamOptions = {},
  ) {
    this.lastEventId = o.lastEventId ?? null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RunStreamEvent> {
    const maxReconnects = this.o.maxReconnects ?? 5;
    const idleTimeout = this.o.idleTimeout ?? 60_000;
    const backoff = this.o.backoff ?? ((n: number) => retryDelay(n) ?? 0);
    const waitUntil = Date.now() + (this.o.startWait ?? 60_000);
    let failures = 0; // reconnects in a row after a connection that delivered no event
    for (;;) {
      // One controller per connection: aborted however the connection ends, so it is never left open.
      const conn = new AbortController();
      const options: RequestOptions = {
        signal: this.o.signal ? AbortSignal.any([this.o.signal, conn.signal]) : conn.signal,
      };
      let closed: Closed | null = null;
      let headers: Headers | null = null;
      let delivered = false;
      let why = 'ended early';
      try {
        const res = await this.client.raw(
          {
            method: 'GET',
            path: `/runs/${seg(this.runId)}/events`,
            safe: true,
            ...(this.lastEventId ? { headers: { 'last-event-id': this.lastEventId } } : {}),
          },
          options,
        );
        headers = res.headers;
        if (!res.body) throw new APIConnectionError('The API sent no event stream.');
        try {
          for await (const f of frames(res.body, { idleTimeout })) {
            if (f.id) this.lastEventId = f.id;
            if (f.data === null) continue;
            const event = parseEvent(f.data);
            if (event.type === 'stream.closed') {
              closed = event;
              break;
            }
            delivered = true;
            if (event.type === 'error') {
              const e = event.error as { code: string; message: string; request_id: string; fields?: FieldError[] };
              throw new StreamError(statusOf(e.code), e, res.headers);
            }
            yield event;
            if (FINAL_EVENTS.has(event.type)) return;
          }
        } catch (err) {
          if (err instanceof AtriumError || this.o.signal?.aborted) throw err;
          // The connection dropped or went quiet mid-stream: pick up from the last event.
          why = err instanceof IdleTimeout ? 'connection idle' : 'connection lost';
        }
      } finally {
        conn.abort();
      }
      if (closed) {
        if (closed.reason === 'api_key_invalid')
          throw new AuthenticationError(
            401,
            { code: 'api_key_invalid', message: 'The API key stopped working during the stream.' },
            headers ?? new Headers(),
          );
        if (closed.resume_from) this.lastEventId = closed.resume_from;
        if (closed.reason === 'not_started') {
          if (Date.now() > waitUntil) throw new APIConnectionError('The run did not start in time.');
          await sleep(1000, this.o.signal);
          continue;
        }
        // The API closes long streams on purpose (hourly): reconnect at once, it's not a failure.
        if (closed.reason === 'reconnect') {
          failures = 0;
          continue;
        }
        why = closed.reason;
      }
      // Only reconnects that bring no event count against the limit; one that did resets it.
      if (delivered) failures = 0;
      else if (++failures > maxReconnects)
        throw new APIConnectionError(`The run's event stream kept closing (${why}).`);
      if (failures > 0) await sleep(backoff(failures - 1), this.o.signal);
    }
  }
}

function parseEvent(data: string): RunStreamEvent {
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    throw new InvalidResponseError('The API sent an event that could not be read.');
  }
  if (typeof event !== 'object' || event === null || typeof (event as { type?: unknown }).type !== 'string')
    throw new InvalidResponseError('The API sent an event that could not be read.');
  return event as RunStreamEvent;
}
