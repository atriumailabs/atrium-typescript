# Atrium TypeScript SDK

The official TypeScript and JavaScript client for the Atrium API. Run your agents from your own
code, follow their runs live, answer their approvals, and manage your workspace, as far as your
role and your key allow.

```sh
npm install @atrium-ai/sdk
```

Node.js 22 or later. Server-side only: the client refuses to run in a web browser, where anyone
could read the key.

The types use the platform `fetch` types (`Request`, `Response`, `AbortSignal`): your project needs
`"lib": ["DOM"]` or `@types/node` in its TypeScript setup.

## Set up

Make an API key on the **Developer** page in Atrium and copy the API address shown there.

```sh
export ATRIUM_API_KEY=atr_...
export ATRIUM_BASE_URL=https://your-atrium.example.com/api/public/v1
```

```ts
import { Atrium } from '@atrium-ai/sdk';

const atrium = new Atrium(); // reads ATRIUM_API_KEY and ATRIUM_BASE_URL

const me = await atrium.me.get();
console.log(me.role, me.key.scopes); // what this key may do
```

## What a key can do

A key acts for the person who made it, with that person's role in the workspace read live on every
call, narrowed to the scopes picked for the key. If the person's role changes, so does what the key
can do; if they leave the workspace, the key stops working. Workspace management (agents, members,
webhooks, logs) works only while an owner has turned on **Let keys manage the workspace** on the
Developer page; `me.get()` always works and `management_enabled` says whether it's on.

| Role | Can do through the API |
|---|---|
| Member | Run their own and their teams' agents; read and delete their own conversations; make personal agents; their own webhooks |
| Agent builder | All of the above, plus team agents |
| Admin, owner | All of the above, plus workspace agents, members, teams, connectors, channels, workspace webhooks, service accounts, usage, the audit and activity logs |
| Billing admin | Credits and usage only (keys with billing scopes and no agents) |
| Service account | What an admin gave it: the agents and scopes on its key |

Anything else answers `PermissionDeniedError` (code `forbidden` for the role, `insufficient_scope`
for the key) or `NotFoundError` for things the key's person can't see.

## Run an agent

```ts
const [agent] = (await atrium.agents.list()).data;

// Start a run and wait until it finishes or needs an answer.
const run = await atrium.runs.createAndWait(agent.id, { input: 'Summarise yesterday’s tickets' });
if (run.status === 'completed') console.log(run.output);
if (run.status === 'waiting') console.log('Needs an answer:', run.pending);
```

Follow a run as it happens. The stream resumes by itself if the connection drops, and ends with
the run's final event:

```ts
const run = await atrium.runs.create(agent.id, { input: 'Draft the weekly update' });
for await (const event of atrium.runs.stream(run.id)) {
  if (event.type === 'message.delta') process.stdout.write(event.text);
  if (event.type === 'approval.requested') {
    await atrium.runs.answerApproval(run.id, { approval_id: event.approval_id, decision: 'once' });
  }
}
```

Keep talking in the same conversation by passing `conversation_id` from the first run.

Leaving the loop (a `break`, an error, the final event) closes the connection at once; an
abandoned stream never holds one of the API's stream slots. The stream reconnects when the API asks
or the connection drops, counting only reconnects in a row that brought no event (`maxReconnects`,
default 5), with back-off between them. A connection silent for 60 s (the API sends a heartbeat
every 15 s) is treated as lost and resumed (`idleTimeout`); a stream has no total time limit.
`createAndWait(agentId, body, { timeout })` takes an overall deadline in milliseconds and throws
`APITimeoutError` when it runs out (the run keeps going).

## Pages

Lists come a page at a time. Await one page, or iterate every item:

```ts
const page = await atrium.runs.list({ agent_id: agent.id, limit: 20 });
page.data; page.hasNextPage();

for await (const r of atrium.runs.list({ status: 'failed' })) console.log(r.id);
```

## Manage the workspace (admins and owners)

```ts
for await (const m of atrium.members.list()) console.log(m.email, m.role);

const team = (await atrium.teams.list()).data[0];
await atrium.agents.create({ name: 'Support triage', description: 'First look at new tickets', scope: 'team', team_id: team.id });

for await (const e of atrium.audit.list({ outcome: 'denied' })) console.log(e.action, e.actor);
```

Billing admins read credits and usage:

```ts
const credits = await atrium.billing.credits();
const usage = await atrium.usage.get({ days: 30 });
```

## Webhooks

```ts
const endpoint = await atrium.webhooks.create({
  url: 'https://example.com/atrium-hook',
  audience: 'own',
  event_types: ['run.completed', 'run.failed', 'run.waiting'],
});
// endpoint.secret is shown once: store it now.
```

Verify each delivery before acting on it, using the body exactly as received:

```ts
app.post('/atrium-hook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const event = await atrium.webhooks.verify(req.body, req.headers, process.env.ATRIUM_WEBHOOK_SECRET!);
    // Dedupe on the webhook-id header; deliveries can repeat.
    if (event.type === 'run.completed') console.log(event.data.id);
    res.sendStatus(204);
  } catch {
    res.sendStatus(400);
  }
});
```

## Errors and retries

Errors are typed: `AuthenticationError` (401), `InsufficientCreditsError` (402),
`PermissionDeniedError` (403), `NotFoundError` (404), `ConflictError` (409), `RateLimitError`
(429), `InternalServerError` (5xx), and `APIConnectionError` / `APITimeoutError`. Each API error has
`status`, a stable `code`, `message` and `requestId` (quote it to support).

The client retries what is safe to send twice: reads, updates, deletes, run stops, and creates,
which carry an `Idempotency-Key` made once per call (pass `{ idempotencyKey }` to use your own).
It waits as `Retry-After` says. Webhook endpoint creation is never retried, because its answer
holds the secret. Change the defaults with `new Atrium({ maxRetries, timeout })` or per call.
If `Retry-After` asks for more than 60 seconds the client doesn't wait: the error is thrown at once.
A delete that is retried and then finds nothing counts as done.

`timeout` is the time one attempt may take in all (connecting, waiting and reading the answer); a
retry gets a fresh allowance. Pass an `AbortSignal` as `signal` to cancel. Other errors:
`InvalidResponseError` (the API sent something unreadable) and `StreamError` (an error event in a
stream; its `status` is 503 for codes ending in `_unavailable`, else 500).
The key and header values are checked when the client is made, and never appear in an error.
Ids that are empty, `.` or `..` are refused before any request is sent.

## Versions

The SDK follows semantic versioning. Each release is generated from one dated API version, sent
on every request as `Atrium-Version` (`API_VERSION`). See the [changelog](CHANGELOG.md).
