/**
 * The Atrium client. Each resource (`client.agents`, `client.runs`, …) has one method per API
 * operation, generated from the OpenAPI document; a call does only what the key's person may do in
 * Atrium and the key's scopes allow.
 */
import { APIClient, type ClientOptions, type RequestOptions } from './core/client.js';
import { APITimeoutError } from './core/errors.js';
import { RunStream, type StreamOptions } from './core/streaming.js';
import { type VerifyOptions, verifyWebhook, type WebhookEvent } from './core/webhooks.js';
import * as G from './generated/resources.js';
import type { components } from './generated/schema.js';

type Run = components['schemas']['Run'];
type RunCreate = components['schemas']['RunCreate'];

/** Settings for `createAndWait`: the usual per-call ones, except that `timeout` is for the whole wait. */
export type WaitOptions = Omit<RequestOptions, 'timeout'> &
  Pick<StreamOptions, 'startWait' | 'idleTimeout'> & {
    /**
     * Milliseconds the whole call may take, from starting the run to getting it back. When it runs
     * out the call throws `APITimeoutError`; the run itself keeps going. No limit by default.
     * Each request inside still has the client's own per-attempt `timeout`.
     */
    timeout?: number;
  };

const FINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export class Runs extends G.Runs {
  /** The run's events as they happen, resuming by itself; ends with the run's final event. */
  stream(runId: string, options?: StreamOptions): RunStream {
    return new RunStream(this.client, runId, options);
  }

  /**
   * Starts a run and waits until it finishes or needs an answer (an approval or a question), then
   * returns it. Check `status`: `waiting` means `pending` says what it needs.
   */
  async createAndWait(agentId: string, body: RunCreate, options: WaitOptions = {}): Promise<Run> {
    const { timeout, startWait, idleTimeout, ...call } = options;
    const deadline = timeout === undefined ? undefined : AbortSignal.timeout(timeout);
    const signals = [options.signal, deadline].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const per: RequestOptions = signal ? { ...call, signal } : call;
    try {
      const run = await this.create(agentId, body, per);
      if (FINAL_STATUSES.has(run.status)) return run;
      const s: StreamOptions = {};
      if (signal) s.signal = signal;
      if (startWait !== undefined) s.startWait = startWait;
      if (idleTimeout !== undefined) s.idleTimeout = idleTimeout;
      // Leaving the loop closes the stream's connection at once.
      for await (const event of this.stream(run.id, s))
        if (event.type === 'approval.requested' || event.type === 'clarify.requested') break;
      return await this.get(run.id, per);
    } catch (err) {
      if (deadline?.aborted && !options.signal?.aborted) throw new APITimeoutError('The run did not finish in time.');
      throw err;
    }
  }
}

export class Webhooks extends G.Webhooks {
  /** Checks a delivery's signature and returns its event. See `verifyWebhook`. */
  verify(
    rawBody: string | Uint8Array,
    headers: Parameters<typeof verifyWebhook>[1],
    secret: string,
    options?: VerifyOptions,
  ): Promise<WebhookEvent> {
    return verifyWebhook(rawBody, headers, secret, options);
  }
}

export class Atrium extends APIClient {
  readonly activity = new G.Activity(this);
  readonly agents = new G.Agents(this);
  readonly audit = new G.Audit(this);
  readonly billing = new G.Billing(this);
  readonly channels = new G.Channels(this);
  readonly connectedAgents = new G.ConnectedAgents(this);
  readonly connectors = new G.Connectors(this);
  readonly conversations = new G.Conversations(this);
  readonly marketplace = new G.Marketplace(this);
  readonly me = new G.Me(this);
  readonly members = new G.Members(this);
  readonly runs = new Runs(this);
  readonly serviceAccounts = new G.ServiceAccounts(this);
  readonly teams = new G.Teams(this);
  readonly usage = new G.Usage(this);
  readonly webhooks = new Webhooks(this);

  constructor(options?: ClientOptions) {
    super(options);
  }
}
