import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { retryDelay } from '../src/core/client.js';
import {
  API_VERSION,
  APIConnectionError,
  APITimeoutError,
  Atrium,
  AtriumError,
  AuthenticationError,
  ConflictError,
  InvalidResponseError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  StreamError,
  VERSION,
  verifyWebhook,
  WebhookVerificationError,
} from '../src/index.js';

const KEY = 'atr_test_secretsecretsecret';
const BASE = 'https://atrium.example.com/api/public/v1';

interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

/** A stand-in API: answers each request with the next reply. */
function stub(...replies: Array<Response | Error | ((s: Seen) => Response)>) {
  const seen: Seen[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const s: Seen = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    seen.push(s);
    const r = replies.shift();
    if (!r) throw new Error('no more replies');
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(s) : r;
  };
  return { seen, client: new Atrium({ apiKey: KEY, baseUrl: BASE, fetch: fetch as typeof globalThis.fetch }) };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const apiError = (status: number, code: string, headers: Record<string, string> = {}) =>
  json(status, { error: { code, message: `Refused: ${code}.`, request_id: 'req_1' } }, headers);

describe('settings', () => {
  it('needs a key and an address, and keeps http to local addresses', () => {
    expect(() => new Atrium({ baseUrl: BASE, apiKey: '' })).toThrow(/API key/);
    expect(() => new Atrium({ apiKey: KEY, baseUrl: '' })).toThrow(/API address/);
    expect(() => new Atrium({ apiKey: KEY, baseUrl: 'http://atrium.example.com/public/v1' })).toThrow(/https/);
    expect(() => new Atrium({ apiKey: KEY, baseUrl: 'https://u:p@atrium.example.com' })).toThrow(/user name/);
    expect(new Atrium({ apiKey: KEY, baseUrl: 'http://localhost:4011/public/v1/' }).baseUrl).toBe(
      'http://localhost:4011/public/v1',
    );
  });

  it('refuses to run in a browser unless told to', () => {
    const g = globalThis as { document?: unknown };
    g.document = {};
    try {
      expect(() => new Atrium({ apiKey: KEY, baseUrl: BASE })).toThrow(/browser/);
      expect(() => new Atrium({ apiKey: KEY, baseUrl: BASE, dangerouslyAllowBrowser: true })).not.toThrow();
    } finally {
      delete g.document;
    }
  });

  it('keeps its version in step with package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});

describe('requests', () => {
  it('sends the key, the API version and its own name, and answers JSON', async () => {
    const { client, seen } = stub(json(200, { object: 'key_owner', role: 'member' }));
    expect(await client.me.get()).toMatchObject({ role: 'member' });
    const h = seen[0]?.headers;
    expect(h?.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(h?.get('atrium-version')).toBe(API_VERSION);
    expect(h?.get('user-agent')).toBe(`atrium-sdk-typescript/${VERSION}`);
    expect(seen[0]?.url.pathname).toBe('/api/public/v1/me');
  });

  it('puts path ids in safely, drops empty query values and sends bodies as JSON', async () => {
    const { client, seen } = stub(
      json(200, { object: 'list', data: [], has_more: false, next_cursor: null }),
      json(204, null),
    );
    await client.runs.list({ agent_id: 'a/b', status: undefined });
    expect(seen[0]?.url.search).toBe('?agent_id=a%2Fb');
    await client.conversations.delete('a b', 'c?d');
    expect(seen[1]?.url.pathname).toBe('/api/public/v1/agents/a%20b/conversations/c%3Fd');
  });

  it('turns errors into typed errors with the API’s code and request id, never the key', async () => {
    const { client } = stub(apiError(403, 'insufficient_scope'), apiError(404, 'not_found'));
    const e = await client.members.list().then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(PermissionDeniedError);
    expect(e).toMatchObject({ status: 403, code: 'insufficient_scope', requestId: 'req_1' });
    expect(String((e as Error).message) + JSON.stringify(e)).not.toContain(KEY);
    await expect(client.runs.get('x')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('retries', () => {
  it('retries reads after a failure and waits as told', async () => {
    const { client, seen } = stub(
      apiError(503, 'unavailable', { 'retry-after': '0' }),
      new TypeError('socket hang up'),
      json(200, { id: 'r1', status: 'running' }),
    );
    expect(await client.runs.get('r1')).toMatchObject({ id: 'r1' });
    expect(seen).toHaveLength(3);
  });

  it('retries creates with the same idempotency key, and not other writes', async () => {
    const { client, seen } = stub(
      apiError(503, 'unavailable', { 'retry-after': '0' }),
      apiError(409, 'idempotency_in_progress', { 'retry-after': '0' }),
      json(201, { id: 'a1' }),
    );
    await client.agents.create({ name: 'A', scope: 'personal' });
    const keys = seen.map((s) => s.headers.get('idempotency-key'));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    expect(seen[0]?.body).toEqual({ name: 'A', scope: 'personal' });

    const once = stub(apiError(503, 'unavailable', { 'retry-after': '0' }));
    await expect(once.client.webhooks.create({ url: 'https://x.example.com' })).rejects.toThrow('unavailable');
    expect(once.seen).toHaveLength(1);
    expect(once.seen[0]?.headers.get('idempotency-key')).toBeNull();
    const dropped = stub(new TypeError('reset'));
    await expect(dropped.client.webhooks.create({ url: 'https://x.example.com' })).rejects.toBeInstanceOf(
      APIConnectionError,
    );
    expect(dropped.seen).toHaveLength(1);
  });

  it('uses the caller’s own idempotency key, retries a refused 429 and gives up in the end', async () => {
    const { client, seen } = stub(
      apiError(429, 'rate_limited', { 'retry-after': '0' }),
      apiError(429, 'rate_limited', { 'retry-after': '0' }),
      apiError(429, 'rate_limited', { 'retry-after': '0' }),
    );
    const e = await client.runs.create('a1', { input: 'hi' }, { idempotencyKey: 'mine' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RateLimitError);
    expect(seen.map((s) => s.headers.get('idempotency-key'))).toEqual(['mine', 'mine', 'mine']);
  });

  it('marks a conflict retryable only while the same key is still being handled', async () => {
    const { client } = stub(apiError(409, 'conversation_busy'));
    const e = (await client.runs
      .create('a1', { input: 'x' }, { maxRetries: 0 })
      .catch((x: unknown) => x)) as ConflictError;
    expect(e).toBeInstanceOf(ConflictError);
    expect(e.retryable).toBe(false);
  });
});

describe('pages', () => {
  it('gives one page when awaited and every item when iterated', async () => {
    const page = (data: string[], next: string | null) =>
      json(200, { object: 'list', data: data.map((id) => ({ id })), has_more: next !== null, next_cursor: next });
    const { client, seen } = stub(page(['a', 'b'], 'c2'), page(['c'], null), page(['a', 'b'], 'c2'));
    const ids: string[] = [];
    for await (const a of client.agents.list({ limit: 2 })) ids.push(a.id);
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(seen[1]?.url.searchParams.get('cursor')).toBe('c2');
    expect(seen[1]?.url.searchParams.get('limit')).toBe('2');
    const refused = await stub(apiError(403, 'forbidden'))
      .client.members.list()
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PermissionDeniedError);
    const first = await client.agents.list({ limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(first.hasNextPage()).toBe(true);
  });
});

const sse = (...frames: string[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const f of frames) c.enqueue(new TextEncoder().encode(f));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
const frame = (id: string | null, data: object) =>
  `${id ? `id: ${id}\n` : ''}event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`;

describe('run streams', () => {
  it('skips heartbeats, resumes where it stopped when asked to reconnect, and ends with the final event', async () => {
    const { client, seen } = stub(
      sse(
        ': ping\n\n',
        frame('1', { type: 'message.delta', text: 'Hel' }),
        frame(null, {
          type: 'stream.closed',
          reason: 'reconnect',
          status: 'running',
          resume_from: '1',
        }),
      ),
      sse(frame('2', { type: 'message.delta', text: 'lo' }), frame('3', { type: 'run.completed', output: 'Hello' })),
    );
    const s = client.runs.stream('r1');
    const types: string[] = [];
    for await (const e of s) types.push(e.type);
    expect(types).toEqual(['message.delta', 'message.delta', 'run.completed']);
    expect(seen[1]?.headers.get('last-event-id')).toBe('1');
    expect(s.lastEventId).toBe('3');
  });

  it('reconnects after the connection drops, and stops on a bad key or an error event', async () => {
    let pulls = 0;
    const dropped = new Response(
      new ReadableStream({
        pull(c) {
          pulls += 1;
          if (pulls === 1) c.enqueue(new TextEncoder().encode(frame('4', { type: 'message.delta', text: 'x' })));
          else c.error(new TypeError('reset'));
        },
      }),
      { status: 200 },
    );
    const { client, seen } = stub(dropped, sse(frame('5', { type: 'run.failed', error: { code: 'x', message: 'y' } })));
    const got: string[] = [];
    for await (const e of client.runs.stream('r1')) got.push(e.type);
    expect(got).toEqual(['message.delta', 'run.failed']);
    expect(seen[1]?.headers.get('last-event-id')).toBe('4');

    const bad = stub(
      sse(frame(null, { type: 'stream.closed', reason: 'api_key_invalid', status: null, resume_from: null })),
    );
    await expect(async () => {
      for await (const _ of bad.client.runs.stream('r1'));
    }).rejects.toBeInstanceOf(AuthenticationError);
    const failed = stub(
      sse(frame(null, { type: 'error', error: { code: 'engine_unavailable', message: 'm', request_id: 'q' } })),
    );
    await expect(async () => {
      for await (const _ of failed.client.runs.stream('r1'));
    }).rejects.toBeInstanceOf(StreamError);
  });

  it('waits for a run to finish, or to need an answer', async () => {
    const { client, seen } = stub(
      json(201, { id: 'r9', status: 'running' }),
      sse(
        frame('1', {
          type: 'approval.requested',
          approval_id: 'a',
          command: 'ls',
          description: 'd',
          choices: ['once'],
        }),
      ),
      json(200, { id: 'r9', status: 'waiting', pending: { kind: 'approval' } }),
    );
    expect(await client.runs.createAndWait('a1', { input: 'go' })).toMatchObject({ status: 'waiting' });
    expect(seen.map((s) => `${s.method} ${s.url.pathname.replace('/api/public/v1', '')}`)).toEqual([
      'POST /agents/a1/runs',
      'GET /runs/r9/events',
      'GET /runs/r9',
    ]);
    expect(seen[0]?.headers.get('idempotency-key')).toBeTruthy();
  });
});

describe('webhooks', () => {
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const headers = {
    'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
    'webhook-timestamp': '1614265330',
    'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  };
  const body = '{"test": 2432232314}';

  it('accepts the Standard Webhooks published example, and either signature during a rotation', async () => {
    expect(await verifyWebhook(body, headers, secret, { now: 1614265330 })).toEqual({ test: 2432232314 });
    const rotated = { ...headers, 'webhook-signature': `v1,bm90IGl0 ${headers['webhook-signature']}` };
    await expect(verifyWebhook(body, new Headers(rotated), secret, { now: 1614265330 })).resolves.toBeTruthy();
    const { client } = stub();
    await expect(client.webhooks.verify(body, headers, secret, { now: 1614265330 })).resolves.toBeTruthy();
  });

  it('refuses a changed body, an old timestamp, missing headers and a bad secret', async () => {
    const now = { now: 1614265330 };
    await expect(verifyWebhook(`${body} `, headers, secret, now)).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(verifyWebhook(body, headers, secret, { now: 1614265330 + 301 })).rejects.toThrow(/too old/);
    await expect(verifyWebhook(body, { 'webhook-id': 'x' }, secret, now)).rejects.toThrow(/missing/);
    await expect(verifyWebhook(body, headers, 'nope', now)).rejects.toThrow(/whsec_/);
    await expect(verifyWebhook(body, headers, 'whsec_c2VjcmV0', now)).rejects.toThrow(/does not match/);
    expect(new WebhookVerificationError('x')).toBeInstanceOf(AtriumError);
  });
});

const noWait = { backoff: () => 0 };
const enc = (s: string) => new TextEncoder().encode(s);

/** A stream body that stays open after its chunks and records being cancelled. */
function openStream(chunks: string[], seen: { cancelled: boolean }) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(enc(x));
      },
      cancel() {
        seen.cancelled = true;
      },
    }),
    { status: 200 },
  );
}

/** Stand-in `fetch` that also keeps each request's abort signal. */
type SignalReply = Response | Error | ((signal: AbortSignal) => Response);

/** A body that never ends but, like a real one, errors when the request is aborted. */
const hang = (signal: AbortSignal) =>
  new Response(
    new ReadableStream({
      start(c) {
        signal.addEventListener('abort', () => c.error(signal.reason));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

function signalStub(...replies: SignalReply[]) {
  const signals: AbortSignal[] = [];
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) signals.push(init.signal);
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const r = replies.shift();
    if (!r) throw new Error('no more replies');
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(init?.signal as AbortSignal) : r;
  };
  return {
    signals,
    calls,
    client: new Atrium({ apiKey: KEY, baseUrl: BASE, fetch: fetch as typeof globalThis.fetch }),
  };
}

describe('abandoned streams are released', () => {
  it('cancels the connection when the caller leaves the loop', async () => {
    const seen = { cancelled: false };
    const { client, signals } = signalStub(openStream([frame('1', { type: 'message.delta', text: 'a' })], seen));
    for await (const _ of client.runs.stream('r1')) break;
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.cancelled).toBe(true);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('cancels it after the final event and after stream.closed, too', async () => {
    const a = { cancelled: false };
    const done = openStream([frame('1', { type: 'run.completed', output: 'x' })], a);
    const b = { cancelled: false };
    const closed = openStream(
      [frame(null, { type: 'stream.closed', reason: 'reconnect', status: 'running', resume_from: '1' })],
      b,
    );
    const c = { cancelled: false };
    const { client } = signalStub(closed, openStream([frame('2', { type: 'run.completed', output: 'x' })], c));
    for await (const _ of client.runs.stream('r1', noWait));
    expect([b.cancelled, c.cancelled]).toEqual([true, true]);
    const one = signalStub(done);
    for await (const _ of one.client.runs.stream('r1'));
    expect(a.cancelled).toBe(true);
  });

  it('createAndWait releases the stream when the run needs an answer', async () => {
    const seen = { cancelled: false };
    const approval = {
      type: 'approval.requested',
      approval_id: 'a',
      command: 'ls',
      description: 'd',
      choices: ['once'],
    };
    const { client } = signalStub(
      json(201, { id: 'r9', status: 'running' }),
      openStream([frame('1', approval)], seen),
      json(200, { id: 'r9', status: 'waiting' }),
    );
    await client.runs.createAndWait('a1', { input: 'go' });
    expect(seen.cancelled).toBe(true);
  });
});

describe('reconnects', () => {
  it('counts only reconnects in a row that brought no event', async () => {
    const reconnect = (n: number) =>
      sse(
        frame(String(n), { type: 'message.delta', text: 'x' }),
        frame(null, { type: 'stream.closed', reason: 'reconnect', status: 'running', resume_from: String(n) }),
      );
    const replies = [1, 2, 3, 4, 5, 6, 7].map(reconnect);
    const { client } = stub(...replies, sse(frame('8', { type: 'run.completed', output: 'ok' })));
    const got: string[] = [];
    for await (const e of client.runs.stream('r1', noWait)) got.push(e.type);
    expect(got).toHaveLength(8);
  });

  it('gives up after maxReconnects connections in a row with no event, backing off between them', async () => {
    const closed = () =>
      sse(frame(null, { type: 'stream.closed', reason: 'slow_consumer', status: 'running', resume_from: null }));
    const { client, seen } = stub(closed(), closed(), closed());
    const waits: number[] = [];
    const e = await (async () => {
      for await (const _ of client.runs.stream('r1', {
        maxReconnects: 2,
        backoff: (n) => {
          waits.push(n);
          return 0;
        },
      }));
    })().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(APIConnectionError);
    expect(String(e)).toMatch(/kept closing/);
    expect(seen).toHaveLength(3);
    expect(waits).toEqual([0, 1]);
  });

  it("keeps a quiet run going across the API's hourly reconnects", async () => {
    const hourly = () =>
      sse(frame(null, { type: 'stream.closed', reason: 'reconnect', status: 'running', resume_from: '3' }));
    const replies = [1, 2, 3, 4, 5, 6, 7].map(hourly);
    const waits: number[] = [];
    const { client } = stub(...replies, sse(frame('4', { type: 'run.completed', output: 'ok' })));
    const got: string[] = [];
    for await (const e of client.runs.stream('r1', {
      maxReconnects: 2,
      backoff: (n) => {
        waits.push(n);
        return 0;
      },
    }))
      got.push(e.type);
    expect(got).toEqual(['run.completed']);
    expect(waits).toEqual([]);
  });

  it('sleeps abortably between reconnects', async () => {
    const closed = sse(
      frame(null, { type: 'stream.closed', reason: 'slow_consumer', status: 'running', resume_from: null }),
    );
    const { client } = stub(closed);
    const ac = new AbortController();
    const run = (async () => {
      for await (const _ of client.runs.stream('r1', { signal: ac.signal, backoff: () => 60_000 }));
    })();
    setTimeout(() => ac.abort(new Error('stop')), 20);
    await expect(run).rejects.toThrow('stop');
  });

  it('treats a silent connection as lost after the idle timeout and resumes', async () => {
    const seen = { cancelled: false };
    const { client, seen: reqs } = stub(
      openStream([frame('1', { type: 'message.delta', text: 'a' })], seen),
      sse(frame('2', { type: 'run.completed', output: 'x' })),
    );
    const got: string[] = [];
    for await (const e of client.runs.stream('r1', { idleTimeout: 30, ...noWait })) got.push(e.type);
    expect(got).toEqual(['message.delta', 'run.completed']);
    expect(reqs[1]?.headers.get('last-event-id')).toBe('1');
    expect(seen.cancelled).toBe(true);
  });
});

describe('event parsing', () => {
  it('keeps the id when a CRLF is split between chunks', async () => {
    const data = JSON.stringify({ type: 'message.delta', text: 'a' });
    const { client } = stub(
      sse('id: 5\r', `\ndata: ${data}\r\n\r\n`, `data: ${JSON.stringify({ type: 'run.completed', output: 'x' })}\n\n`),
    );
    const s = client.runs.stream('r1');
    const ids: Array<string | null> = [];
    for await (const _ of s) ids.push(s.lastEventId);
    expect(ids).toEqual(['5', '5']);
  });

  it('lets an id-only frame move the last event id', async () => {
    const { client, seen } = stub(
      sse(
        'id: 7\n\n',
        frame(null, { type: 'stream.closed', reason: 'reconnect', status: 'running', resume_from: null }),
      ),
      sse(frame('8', { type: 'run.completed', output: 'x' })),
    );
    for await (const _ of client.runs.stream('r1', noWait));
    expect(seen[1]?.headers.get('last-event-id')).toBe('7');
  });

  it('fails at once, with a clear error, on an event that is not JSON', async () => {
    const { client, seen } = stub(sse('data: {nope\n\n'));
    const e = await (async () => {
      for await (const _ of client.runs.stream('r1', noWait));
    })().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(InvalidResponseError);
    expect(e).toBeInstanceOf(AtriumError);
    expect(String(e)).toMatch(/could not be read/);
    expect(seen).toHaveLength(1);
  });

  it('gives a mid-stream error a status that fits it', async () => {
    const err = (code: string) => sse(frame(null, { type: 'error', error: { code, message: 'm', request_id: 'q' } }));
    const run = async (code: string) => {
      const { client } = stub(err(code));
      return (await (async () => {
        for await (const _ of client.runs.stream('r1'));
      })().catch((x: unknown) => x)) as StreamError;
    };
    expect((await run('engine_unavailable')).status).toBe(503);
    expect((await run('boom')).status).toBe(500);
  });
});

describe('secrets and headers', () => {
  it('refuses a key with control characters, without showing it', () => {
    const bad = `${KEY}\nx`;
    const e = (() => {
      try {
        new Atrium({ apiKey: bad, baseUrl: BASE });
      } catch (x) {
        return x as Error;
      }
    })();
    expect(e).toBeInstanceOf(AtriumError);
    expect(e?.message).not.toContain('secret');
    expect(new Atrium({ apiKey: `  ${KEY}\n`, baseUrl: BASE })).toBeTruthy();
  });

  it('refuses bad default and per-call header values, and never echoes them', async () => {
    const e = (() => {
      try {
        new Atrium({ apiKey: KEY, baseUrl: BASE, defaultHeaders: { 'x-team': 'a\nb' } });
      } catch (x) {
        return x as Error;
      }
    })();
    expect(e?.message).toMatch(/x-team/);
    expect(e?.message).not.toContain('a\nb');
    const { client } = stub(json(200, {}));
    await expect(client.me.get({ headers: { 'x-a': 'ok\r\nbad' } })).rejects.toBeInstanceOf(AtriumError);
  });

  it('keeps what a failing fetch says out of its errors', async () => {
    const leaky = new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value`);
    const { client } = stub(leaky);
    const e = (await client.runs.get('r1', { maxRetries: 0 }).catch((x: unknown) => x)) as Error;
    expect(e).toBeInstanceOf(APIConnectionError);
    expect(e.message).not.toContain(KEY);
    expect(e.message).toContain('TypeError');
  });

  it('sends one header per name, ours winning over other capitalisations', async () => {
    const { client, seen } = stub(json(201, { id: 'a1' }));
    const c2 = new Atrium({
      apiKey: KEY,
      baseUrl: BASE,
      defaultHeaders: { Authorization: 'Bearer other', 'X-Team': 'x' },
      fetch: ((_: unknown, init?: RequestInit) => {
        seen.push({ url: new URL(BASE), method: '', headers: new Headers(init?.headers), body: init?.headers });
        return Promise.resolve(json(201, { id: 'a1' }));
      }) as typeof fetch,
    });
    await c2.agents.create(
      { name: 'A', scope: 'personal' },
      { headers: { 'Idempotency-Key': 'theirs', 'ATRIUM-VERSION': '1' } },
    );
    const raw = Object.keys(seen[0]?.body as Record<string, string>);
    expect(new Set(raw).size).toBe(raw.length);
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.get('atrium-version')).toBe(API_VERSION);
    expect(seen[0]?.headers.get('idempotency-key')).not.toBe('theirs');
    expect(seen[0]?.headers.get('x-team')).toBe('x');
    expect(client).toBeTruthy();
  });
});

describe('path ids', () => {
  it('refuses empty, "." and ".." ids', () => {
    const { client } = stub();
    for (const id of ['', '.', '..']) {
      expect(() => client.runs.get(id)).toThrow(AtriumError);
      expect(() => client.agents.delete(id)).toThrow(/path/);
    }
  });
});

describe('answers', () => {
  it('treats a 404 on a retried delete as done, but not on a first try', async () => {
    const retried = stub(apiError(503, 'unavailable', { 'retry-after': '0' }), apiError(404, 'not_found'));
    await expect(retried.client.agents.delete('a1')).resolves.toBeUndefined();
    const first = stub(apiError(404, 'not_found'));
    await expect(first.client.agents.delete('a1')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('answers a body that times out while being read as a timeout, and retries a read', async () => {
    const { client, calls } = signalStub(hang, json(200, { id: 'r1', status: 'running' }));
    expect((await client.runs.get('r1', { timeout: 30 })).id).toBe('r1');
    expect(calls).toHaveLength(2);
    const w = signalStub(hang);
    await expect(w.client.webhooks.create({ url: 'https://x.example.com' }, { timeout: 30 })).rejects.toBeInstanceOf(
      APITimeoutError,
    );
  });

  it('raises a clear error for a 2xx body that is not JSON', async () => {
    const { client } = stub(new Response('<html>', { status: 200 }));
    await expect(client.runs.get('r1')).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it('gives up at once when asked to wait longer than the cap', async () => {
    const { client, seen } = stub(apiError(429, 'rate_limited', { 'retry-after': '3600' }));
    const t = Date.now();
    await expect(client.runs.get('r1')).rejects.toBeInstanceOf(RateLimitError);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(seen).toHaveLength(1);
    expect(retryDelay(0, new Headers({ 'retry-after': '60' }))).toBe(60_000);
    expect(retryDelay(0, new Headers({ 'retry-after': '61' }))).toBeNull();
  });

  it('gives createAndWait an overall deadline', async () => {
    const { client } = signalStub(json(201, { id: 'r9', status: 'running' }), hang);
    await expect(client.runs.createAndWait('a1', { input: 'go' }, { timeout: 80 })).rejects.toBeInstanceOf(
      APITimeoutError,
    );
  });
});

describe('webhook bytes', () => {
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const sign = (id: string, ts: string, body: Uint8Array) =>
    createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
      .update(Buffer.concat([Buffer.from(`${id}.${ts}.`), body]))
      .digest('base64');
  const hdr = (body: Uint8Array) => ({
    'webhook-id': 'e1',
    'webhook-timestamp': '1700000000',
    'webhook-signature': `v1,${sign('e1', '1700000000', body)}`,
  });

  it('signs the bytes as received, not a decoded copy', async () => {
    const bytes = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    const ok = await verifyWebhook(bytes, hdr(bytes), secret, { now: 1700000000 });
    expect(ok).toEqual({ a: '�' });
    const decoded = Buffer.from(bytes.toString('utf8'));
    await expect(verifyWebhook(bytes, hdr(decoded), secret, { now: 1700000000 })).rejects.toThrow(/does not match/);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
    await expect(verifyWebhook(bom, hdr(bom), secret, { now: 1700000000 })).rejects.toThrow(/not JSON/);
  });
});
