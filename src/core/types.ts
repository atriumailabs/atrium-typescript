/** Settings and call shapes shared by the client, its pages and the generated resources. */

export interface ClientOptions {
  /** An Atrium API key. Defaults to `ATRIUM_API_KEY`. */
  apiKey?: string;
  /** The API address ending in `/public/v1`, as the Developer page shows it. Defaults to `ATRIUM_BASE_URL`. */
  baseUrl?: string;
  /**
   * Milliseconds each attempt may take in all, connecting, waiting and reading the answer (a retry
   * gets a fresh allowance). Default 60 000. Streams use it only until the connection is open.
   */
  timeout?: number;
  /** Retries after a failure that is safe to retry. Default 2. */
  maxRetries?: number;
  /** Headers sent with every request. */
  defaultHeaders?: Record<string, string>;
  /** A `fetch` to use instead of the platform's. */
  fetch?: typeof fetch;
  /**
   * The SDK refuses to run in a web browser, where anyone could read the key. Set this only when
   * the key is meant to be public, which an Atrium key never should be.
   */
  dangerouslyAllowBrowser?: boolean;
}

export interface RequestOptions {
  /** For creates: a key of your own, to make a retry of your own call safe. One is made otherwise. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Milliseconds one attempt may take in all. Overrides the client's `timeout`. */
  timeout?: number;
  maxRetries?: number;
  headers?: Record<string, string>;
}

/** One API call, as resource methods describe it. */
export interface Call {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  query?: object | undefined;
  body?: unknown;
  /** Honours `Idempotency-Key`: the SDK sends one, so connection failures can be retried. */
  idempotent?: boolean;
  /** Safe to send twice: reads, updates, deletes, idempotent creates, run stops. */
  safe?: boolean;
  /** The answer is a stream (`text/event-stream`): return the response itself. */
  stream?: boolean;
  headers?: Record<string, string>;
}
