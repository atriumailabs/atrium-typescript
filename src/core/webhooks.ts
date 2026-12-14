/**
 * Verifies a webhook Atrium sent, in the Standard Webhooks format: an HMAC-SHA256 of
 * `<webhook-id>.<webhook-timestamp>.<body>` with the endpoint's `whsec_` secret. Pass the body
 * exactly as received (before any JSON parsing), then dedupe on `webhook-id`.
 */
import type { components } from '../generated/schema.js';
import { AtriumError } from './errors.js';

type S = components['schemas'];
/** Every event Atrium sends to an endpoint. */
export type WebhookEvent =
  | S['WebhookRunCompleted']
  | S['WebhookRunFailed']
  | S['WebhookRunCancelled']
  | S['WebhookRunInterrupted']
  | S['WebhookRunWaiting']
  | S['WebhookTestEvent'];

/** The signature is missing, wrong or too old. Answer 400 and don't act on the body. */
export class WebhookVerificationError extends AtriumError {
  override name = 'WebhookVerificationError';
}

export interface VerifyOptions {
  /** Seconds a signature stays acceptable either side of now. Default 300. */
  tolerance?: number;
  /** For tests: the current time in seconds. */
  now?: number;
}

type HeaderBag = Headers | Record<string, string | string[] | undefined>;

const header = (h: HeaderBag, name: string): string | undefined => {
  if (h instanceof Headers) return h.get(name) ?? undefined;
  const hit = Object.entries(h).find(([k]) => k.toLowerCase() === name)?.[1];
  return Array.isArray(hit) ? hit[0] : hit;
};

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toBase64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));

/** Compares two strings without leaking where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Checks the signature and returns the event. Throws `WebhookVerificationError` when it doesn't
 * match, is too old, or the headers are missing.
 */
export async function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: HeaderBag,
  secret: string,
  o: VerifyOptions = {},
): Promise<WebhookEvent> {
  const id = header(headers, 'webhook-id');
  const ts = header(headers, 'webhook-timestamp');
  const sigs = header(headers, 'webhook-signature');
  if (!id || !ts || !sigs) throw new WebhookVerificationError('The webhook headers are missing.');
  const at = Number(ts);
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(ts) || Math.abs(now - at) > (o.tolerance ?? 300))
    throw new WebhookVerificationError('The webhook timestamp is too old or too far ahead.');
  if (!secret.startsWith('whsec_')) throw new WebhookVerificationError('The secret must start with whsec_.');
  let key: Uint8Array<ArrayBuffer>;
  try {
    key = fromBase64(secret.slice('whsec_'.length));
  } catch {
    throw new WebhookVerificationError('The secret is not valid base64.');
  }
  // Sign the bytes exactly as received: decoding first would drop a BOM and replace invalid bytes.
  const bodyBytes = typeof rawBody === 'string' ? new TextEncoder().encode(rawBody) : rawBody;
  const prefix = new TextEncoder().encode(`${id}.${ts}.`);
  const signed = new Uint8Array(prefix.length + bodyBytes.length);
  signed.set(prefix);
  signed.set(bodyBytes, prefix.length);
  const hmac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = toBase64(await crypto.subtle.sign('HMAC', hmac, signed));
  // During a secret rotation two signatures are sent; either one will do.
  const ok = sigs
    .split(' ')
    .map((s) => s.split(',', 2))
    .some(([v, sig]) => v === 'v1' && sig !== undefined && same(sig, expected));
  if (!ok) throw new WebhookVerificationError('The webhook signature does not match.');
  try {
    // ignoreBOM: keep a leading BOM in the text, so JSON.parse refuses it as it should.
    return JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bodyBytes)) as WebhookEvent;
  } catch {
    throw new WebhookVerificationError('The webhook body is not JSON.');
  }
}
