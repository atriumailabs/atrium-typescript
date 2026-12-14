/**
 * Errors the SDK throws. Every error the API answered is an `APIError` with the API's own `code`,
 * `message` and `request_id`; a subclass names the HTTP status. The API key never appears in one.
 */

/** A field the API refused, with its path as you sent it (`team_id`, `metadata.region`). */
export interface FieldError {
  path: string;
  message: string;
}

/** The base of every error this SDK throws. */
export class AtriumError extends Error {
  override name = 'AtriumError';
}

/** The API answered with an error. */
export class APIError extends AtriumError {
  override name = 'APIError';
  /** A stable code, such as `forbidden`, `insufficient_scope` or `not_found`. */
  readonly code: string;
  /** Quote this when asking for help. */
  readonly requestId: string | null;
  readonly fields: FieldError[];
  readonly headers: Headers;

  constructor(
    readonly status: number,
    body: { code?: string; message?: string; request_id?: string; fields?: FieldError[] } | null,
    headers: Headers,
  ) {
    super(body?.message ?? `The API answered ${status}.`);
    this.code = body?.code ?? 'unknown';
    this.requestId = body?.request_id ?? headers.get('x-request-id');
    this.fields = body?.fields ?? [];
    this.headers = headers;
  }
}

/** 400: the request was malformed; `fields` names what to fix. */
export class BadRequestError extends APIError {
  override name = 'BadRequestError';
}
/** 401: the key is missing, wrong, revoked, expired or no longer acts for its person. */
export class AuthenticationError extends APIError {
  override name = 'AuthenticationError';
}
/** 402: the workspace has no credits left. */
export class InsufficientCreditsError extends APIError {
  override name = 'InsufficientCreditsError';
}
/**
 * 403: refused. `code` says why: `forbidden` (the person's role doesn't allow it),
 * `insufficient_scope` (the key lacks the scope), `api_management_disabled` and others.
 */
export class PermissionDeniedError extends APIError {
  override name = 'PermissionDeniedError';
}
/** 404: it doesn't exist, or the key's person can't see it. */
export class NotFoundError extends APIError {
  override name = 'NotFoundError';
}
/** 409: a conflict. `retryable` is true only while the same idempotency key is still being handled. */
export class ConflictError extends APIError {
  override name = 'ConflictError';
  get retryable(): boolean {
    return this.code === 'idempotency_in_progress';
  }
}
/** 410 or 423: the workspace is being deleted or is suspended. */
export class WorkspaceUnavailableError extends APIError {
  override name = 'WorkspaceUnavailableError';
}
/** 429: too many requests; the SDK has already waited and retried. */
export class RateLimitError extends APIError {
  override name = 'RateLimitError';
}
/** 5xx: the API failed or is unavailable. */
export class InternalServerError extends APIError {
  override name = 'InternalServerError';
}

/** The API answered, but with something this SDK could not read (a body that is not JSON, an event that does not parse). */
export class InvalidResponseError extends AtriumError {
  override name = 'InvalidResponseError';
}

/** The API couldn't be reached. */
export class APIConnectionError extends AtriumError {
  override name = 'APIConnectionError';
}
/** The API didn't answer in time. */
export class APITimeoutError extends APIConnectionError {
  override name = 'APITimeoutError';
}

/** The error for an answer, by status. */
export function errorFor(status: number, body: unknown, headers: Headers): APIError {
  const e = (body as { error?: Record<string, unknown> } | null)?.error;
  const parsed =
    e && typeof e === 'object'
      ? {
          code: typeof e.code === 'string' ? e.code : undefined,
          message: typeof e.message === 'string' ? e.message : undefined,
          request_id: typeof e.request_id === 'string' ? e.request_id : undefined,
          fields: Array.isArray(e.fields) ? (e.fields as FieldError[]) : undefined,
        }
      : null;
  const Kind =
    status === 400
      ? BadRequestError
      : status === 401
        ? AuthenticationError
        : status === 402
          ? InsufficientCreditsError
          : status === 403
            ? PermissionDeniedError
            : status === 404
              ? NotFoundError
              : status === 409
                ? ConflictError
                : status === 410 || status === 423
                  ? WorkspaceUnavailableError
                  : status === 429
                    ? RateLimitError
                    : status >= 500
                      ? InternalServerError
                      : APIError;
  return new Kind(status, parsed, headers);
}
