/**
 * The transport every resource method goes through: the key, the base URL, retries with back-off,
 * idempotency keys, timeouts and errors. Resource methods are generated from the API's OpenAPI
 * document; this file is written by hand.
 */
import { API_VERSION } from '../generated/version.js';
import { VERSION } from '../version.js';
import { APIConnectionError, APITimeoutError, AtriumError, errorFor, InvalidResponseError } from './errors.js';
import { Page, PagePromise, toPage } from './pagination.js';
import type { Call, ClientOptions, RequestOptions } from './types.js';

export type { Call, ClientOptions, RequestOptions } from './types.js';

const RETRY_STATUSES = new Set([408, 500, 502, 503, 504]);
export const MAX_RETRY_WAIT_MS = 60_000;

const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

/** `https`, except for a local development address. */
function checkedBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AtriumError('The base URL is not a valid address. Copy it from the Developer page in Atrium.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || u.hostname.endsWith('.localhost');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
    throw new AtriumError('The base URL must use https (http only for a local development address).');
  if (u.username || u.password) throw new AtriumError('The base URL must not hold a user name or password.');
  return u.href.replace(/\/+$/, '');
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Visible Latin-1 and tab/space: what a `fetch` header value may hold.
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * Checks header names and values before they reach `fetch`, whose own errors quote the value
 * (the API key, for `authorization`). Our errors name the header and never show its value.
 */
function checkedHeaders(h: Record<string, string> | undefined, where: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(h ?? {})) {
    if (!HEADER_NAME.test(name)) throw new AtriumError(`A header name in ${where} is not valid.`);
    if (typeof value !== 'string' || !HEADER_VALUE.test(value))
      throw new AtriumError(
        `The value of the "${name.toLowerCase()}" header in ${where} holds characters a header cannot.`,
      );
    out[name.toLowerCase()] = value.trim();
  }
  return out;
}

/** A sleep that ends early, with the signal's reason, when the signal aborts; the listener never lingers. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * How long to wait before retry `attempt` (0-based): `Retry-After` when sent, else back-off.
 * `null` means the API asked for longer than the 60 s cap: don't wait, give up.
 */
export function retryDelay(attempt: number, headers?: Headers): number | null {
  const after = headers?.get('retry-after');
  if (after) {
    const secs = Number(after);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(after) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return ms > MAX_RETRY_WAIT_MS ? null : ms;
  }
  const base = Math.min(500 * 2 ** attempt, 8000);
  return base * (0.75 + Math.random() * 0.25);
}

/** The error's kind only: its message could quote a header value. */
const kindOf = (err: unknown): string =>
  err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';

interface Sent {
  res: Response;
  /** The body, read inside the attempt's time allowance (`null` for a stream). */
  text: string | null;
  /** A retried DELETE answered 404: the first attempt had already done it. */
  gone: boolean;
}

export class APIClient {
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #headers: Record<string, string>;

  constructor(o: ClientOptions = {}) {
    const rawKey = o.apiKey ?? env('ATRIUM_API_KEY');
    const key = rawKey?.trim();
    if (!key) throw new AtriumError('No API key: pass apiKey or set ATRIUM_API_KEY.');
    if (!/^[\x21-\x7e]+$/.test(key))
      throw new AtriumError('The API key holds spaces, line breaks or other characters a key never has.');
    const base = o.baseUrl ?? env('ATRIUM_BASE_URL');
    if (!base) throw new AtriumError('No API address: pass baseUrl or set ATRIUM_BASE_URL (it ends in /public/v1).');
    const browser = typeof (globalThis as { document?: unknown }).document !== 'undefined';
    if (browser && !o.dangerouslyAllowBrowser)
      throw new AtriumError('The Atrium SDK does not run in a web browser, where the API key would be exposed.');
    this.#apiKey = key;
    this.baseUrl = checkedBaseUrl(base);
    this.timeout = o.timeout ?? 60_000;
    this.maxRetries = o.maxRetries ?? 2;
    this.#fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
    this.#headers = checkedHeaders(o.defaultHeaders, 'defaultHeaders');
  }

  /** Sends one call and returns its JSON answer (`undefined` for 204). */
  async request<T>(call: Call, options?: RequestOptions): Promise<T> {
    const sent = await this.send(call, options, !call.stream);
    if (call.stream) return sent.res as unknown as T;
    if (sent.gone || sent.res.status === 204 || !sent.text) return undefined as T;
    try {
      return JSON.parse(sent.text) as T;
    } catch {
      throw new InvalidResponseError('The API answered with something that is not JSON.');
    }
  }

  /** A list call: a page on its way, which can also be iterated across pages. */
  list<T>(call: Call, options?: RequestOptions): PagePromise<T> {
    return new PagePromise<T>(
      this.request<unknown>(call, options).then((b) => toPage<T>((next) => this.list<T>(next, options), call, b)),
    );
  }

  /** Any call the generated methods don't cover yet. Prefer the resource methods. */
  async raw(call: Call, options?: RequestOptions): Promise<Response> {
    return (await this.send({ ...call, stream: true }, options, false)).res;
  }

  private url(path: string, query?: object): string {
    const u = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      u.searchParams.set(k, String(v));
    }
    return u.href;
  }

  /** The request headers: ours win over anything sent under another capitalisation. */
  private headersFor(call: Call, options: RequestOptions | undefined, idempotencyKey: string | undefined) {
    const headers: Record<string, string> = {
      'user-agent': `atrium-sdk-typescript/${VERSION}`,
      ...this.#headers,
      ...checkedHeaders(call.headers, 'the call'),
      ...checkedHeaders(options?.headers, 'the request options'),
      accept: call.stream ? 'text/event-stream' : 'application/json',
      'atrium-version': API_VERSION,
      authorization: `Bearer ${this.#apiKey}`,
    };
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    return headers;
  }

  private async send(call: Call, options: RequestOptions | undefined, readBody: boolean): Promise<Sent> {
    const retries = options?.maxRetries ?? this.maxRetries;
    // One key for every attempt of this call, so a retry can't do the work twice.
    const idempotencyKey = call.idempotent ? (options?.idempotencyKey ?? crypto.randomUUID()) : undefined;
    const headers = this.headersFor(call, options, idempotencyKey);
    const url = this.url(call.path, call.query);
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);

    for (let attempt = 0; ; attempt++) {
      // The time allowance covers connecting, waiting and reading the whole answer.
      const own = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        own.abort();
      }, options?.timeout ?? this.timeout);
      const signal = options?.signal ? AbortSignal.any([options.signal, own.signal]) : own.signal;
      let res: Response;
      let text: string | null = null;
      try {
        res = await this.#fetch(url, { method: call.method, headers, body, signal });
        if (!res.ok) text = await res.text().catch(() => '');
        else if (readBody) text = await res.text();
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        // Without an answer we can't know whether the API did the work: retry only what's safe.
        if (call.safe && attempt < retries) {
          await sleep(retryDelay(attempt) ?? 0, options?.signal);
          continue;
        }
        if (timedOut) throw new APITimeoutError('The API did not answer in time.');
        throw new APIConnectionError(`Could not reach the API (${kindOf(err)}).`);
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) return { res, text, gone: false };
      // A retried delete that finds nothing: the first attempt had done it before its answer was lost.
      if (res.status === 404 && call.method === 'DELETE' && attempt > 0) return { res, text, gone: true };
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      const error = errorFor(res.status, parsed, res.headers);
      // A 429 was refused before any work, and the same key still being handled is waiting work.
      const retry =
        res.status === 429 ||
        (res.status === 409 && error.code === 'idempotency_in_progress') ||
        (call.safe === true && RETRY_STATUSES.has(res.status));
      const wait = retry && attempt < retries ? retryDelay(attempt, res.headers) : null;
      // Asked to wait longer than the cap: give up now rather than sit there.
      if (wait === null) throw error;
      await sleep(wait, options?.signal);
    }
  }
}

export { Page, PagePromise };
