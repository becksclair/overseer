# Connector Event Subscriptions

Overseer can subscribe to events advertised by a portable plugin's MCP server (for example, WhatsApp chat activity from `waconnectd`). Every verified event of a subscription wakes Kate and reaches the Watch rules broker, without exposing the Owner's control plane to the public internet.

## Every event wakes her

An event begins an ordinary turn in the owner's conversation, with the tools and approvals that a typed message has. It runs in the thread for work, so what the owner types meanwhile is answered at once, but on the model and effort chosen for the chat. The model gets only what belongs to that event, with the latest of the conversation, and not the rest of the thread. The thread keeps the whole turn on record, for when it goes on with an answered card or after a restart. Its other requests are told which app and event it was and what she wrote to the owner, as the chat is. If the turn failed or was cancelled, they and the next event are told that on all of the owner's devices, with the actions on record that it had carried out. `apps/control/src/event-wakes.ts` holds the events until then.

- **What she gets:** the app, the event's name and catalog description, its data, the subscription's arguments and the owner's instructions for it. New WhatsApp messages come with their words. Events of every app come with the owner's errand lists, upcoming calendar and phone calendar, read once as the turn begins. The tools that read notes, files, connected apps, mail, the calendar, the phone's files, location and texts, and the weather are in sight without a search, where they are set up, as in the chat and in the work of a call (`OWNER_LOOKUPS`). An event often only points at something, such as a new mail, so she reads the rest with the app's own tools and answers there if it calls for that.
- **What she may do:** what she may do in any turn. That includes putting a confirmed booking in the owner's calendar or a ticket on their phone, with no card. An event is no word of the owner's, so it approves nothing. A tool of a plugin with `full_access` needs no card, and a message to a person follows the usual rules for messages. If she shows the owner a draft after an event and they answer "send it", on whichever device, [it goes out without a card](adr/0003-tool-plane-mcp-and-portable-plugins.md).
- **Which events:** all of them, also from a group or a subscription with `silent` or `badge` delivery. These settings decide about the notice on the owner's devices. A paused subscription brings no events. A message that an objective was waiting for goes to that objective instead, and what the inbox already has wakes her no second time.
- **When:** five seconds after the last event of a burst, and at most a minute after the first. A chat is a burst of its own, and so is everything else from one app. People say one thing in several messages, so an event that names a chat (`chat_id` in its data), whichever app it is from, waits a minute after the last message, and at most three after the first. Only what is written to Kate's own number does not wait so long. A call or work that is under way comes first, and then the turn has all that arrived meanwhile. The turn runs beside the chat, so what the owner types meanwhile is answered at once. What they ask for on a call meanwhile comes right after it.
- **Once:** the event waits in `pending_event_wakes` from the transaction that settles its receipt until the one that begins its turn. A repeated delivery, a retry or a restart brings no second turn. If the daemon stops before the model has the turn, the event is given to it again. If it stops in the middle, the same turn goes on in its thread with its tools, and is told to check first what is already done.
- **What the owner sees:** if she has something for them, a row in the chat names the app and the event, right above what she says. Her words reach the owner's devices as a message of hers, and a tap opens them in the chat. A question, a card and a failure count too, and the inbox names those after the event, such as "Event · WhatsApp". If she has nothing, the chat shows nothing of the turn, and what its helpers found starts no other turn and leaves nothing in the inbox. The ledger keeps it all the same. She tells the owner about every message that somebody writes to them directly, and about what concerns them in a group. With the switch in Settings → Chat off, she writes only if she needs something from them.

### Adding a subscription

Only the two WhatsApp subscriptions are created by themselves. For any other plugin, ask Kate to subscribe once it is installed and connected. She has `list_connector_events` and `subscribe_connector_event`. The daemon renews the subscription from then on.

## Two WhatsApp accounts

The connector can serve two accounts for the owner: `own`, which is the default, and `kate` with a number for Kate herself. Without the second one no call, card or title names an account.

With both, Kate reads either. She writes to the owner from `kate` and to other people from `own`, unless the owner asks otherwise. A card for a message names the account that it goes from, and its confirmation goes through the same one.

What the owner writes from their own number to hers is a request like one typed in the app. It joins the same conversation and has the same authority, and the app shows it. Her answer goes out in that chat. The connector says who is on the other side with `peer_account` in the row of a chat. It is read anew for each message, and names or phone numbers decide nothing. What the two write to each other also arrives in `own`, where it wakes nobody.

If such a request fails for good, the chat gets the words that the app shows for it. Cards and files open only in the app, so the chat says when a card waits there. The connector cuts a message after 8 KB. Kate is told where it was cut and how to read the rest with `read_messages`.

An answer that WhatsApp has not confirmed is looked up with `get_proposal` in the same account before anything else happens to it, and is sent again only if nothing was sent. One that is stuck does not hold up the others.

### Setting up the second account

1. Release the service and the apps.
2. Wait until every app in use is updated. An older one refuses a card or an inbox entry that names an account.
3. Link the number in the connector as the account `kate` of the same person, and restart the connector.
4. Refresh the plugin in Overseer, so that its tools and events offer `account`.
5. Ask Kate to subscribe to `whatsapp.chat_activity` of `whatsapp-mcp/whatsapp` with the arguments `{"account":"kate","include_groups":true}`, and to `whatsapp.send_failed` with `{"account":"kate"}`. Give neither any instructions. Leave the two subscriptions that exist as they are. They are those of `own`.

### What the chat with her number can carry

- **From the owner:** text, replies, photos, files and voice notes. A voice note comes as its transcript. Up to five files of at most 10 MiB each come with a message, and Kate is told of any other, which she can read with the connector's tools.
- **From Kate:** text. Pictures, pages, cards and questions with choices show in the app. A failed request notifies there too.
- **Not covered:** groups that have both numbers, and edits, reactions and deletions. [Persistent objectives](adr/0006-persistent-objectives.md) write from `own`.
- If the connector cannot say who is on the other side, the message is handled as an ordinary event. The next one is looked at anew.

## WhatsApp during a call

With a working events origin and the enabled `whatsapp-mcp/whatsapp` plugin, Overseer registers `whatsapp.chat_activity` and `whatsapp.send_failed` once. It retries initial failures and respects existing filters, pauses and subsequent removals. Changing the server identity requires a new subscription. A custom instruction or pointer-only subscription retains the generic connector path.

Audio messages keep their attachment ID in the Phone inbox. The daemon asks the connector's `get_attachment` for each voice note's transcript, using the owner's configured engine, and saves it on the inbox item. Pending transcripts resume after a restart. The recording itself is fetched only when a client shows or plays it. The daemon keeps the last few in memory and never writes them to disk. Android receives audio and long inbox snapshots in parts because its control socket refuses frames over 256 KiB.

At startup the read-only tools supply unread DMs, possible outstanding replies and group messages with the connector's `possible_mention` signal for the owner. The connector matches a standalone @number for the owner. Adjacent messages and quoted replies alone do not qualify. This lookup runs silently without an events origin.

For the default subscriptions a push supplies a chat pointer. Overseer searches the named chat from the last delivered message with one second of overlap. It checks older unread messages when fresh and delayed messages arrive together. If no new message appears, it also searches earlier history. The initial search starts at subscription time within inbox retention to cover delayed delivery. It deduplicates messages by chat and message ID. Ordinary arrivals update the private inbox and context. Outside a call they also [wake her](#every-event-wakes-her). If the chat cannot be read, she gets the pointer and can try herself. For a direct response after an accepted connector send in the same chat during an owner call, the Decisions model checks the incoming message against the outbound question and current owner turns. A relevant answer or a send failure can prompt Kate at an idle moment. Another client of the same connector is not identified by the WhatsApp message. Reply prepares a local draft request using the chat and message IDs. Mark read changes only the Overseer card.

Run `bun run voice:whatsapp` with the voice self-test credentials and a desktop display (on headless Linux use `xvfb-run -a bun run voice:whatsapp`). It uses a live voice model, isolated home and local synthetic MCP account, replaces the plugin mid-call, pushes signed activity and checks speech and unread cards. It never sends real WhatsApp messages. The real daemon replay below separately verifies the connector responses used for startup and live reads.

## Architecture

### MCP Events client (`PortableMcpPool` + MCP events support)

Portable plugins may declare an MCP server over Streamable HTTP or stdio. When the MCP server advertises `capabilities.events` during `initialize`, Overseer's MCP client extension:

- Sniffs the events capability from JSON, SSE, or stdio initialize replies before the MCP SDK strips unknown capability fields.
- Discovers event descriptors with `events/list`, caching the sorted, unique catalog (up to 64 events; duplicate event names are rejected) and its revision in `portable_mcp_event_cache`.
- Subscribes with `events/subscribe` using `delivery: { mode: "webhook", url, secret }`, requesting a TTL within the 1 minute to 7 day bound.
- Attaches the `Mcp-Name` header on `events/subscribe` and `events/unsubscribe` and validates the event's JSON input schema before sending.
- Unsubscribes idempotently with `events/unsubscribe`.
- Invokes only read-only tools during hydration through `PortableMcpPool.callReadOnlyTool`, which refuses any tool whose `annotations.readOnlyHint` is not `true`, even under `full_access`.

### SQLite schema v63

Ledger schema v63 adds three strict tables in `apps/control/src/connector-event-store.ts`:

- `portable_mcp_event_cache`: cached event catalogs keyed by `(plugin, server)` with an events revision.
- `connector_event_subscriptions`: the durable subscription lifecycle, callback token/URL, current and previous HMAC secrets, remote subscription id, lease/TTL, hydration mode, delivery action, owner instructions, last error, and consecutive failure count.
- `connector_event_receipts`: one row per received `(subscription_id, webhook_id)` with `dispatch_state` in `pending | dispatched | failed` and a scrubbed dispatch error. Receipt rows cascade-delete when their subscription is removed.

Public snapshots and subscription summaries structurally omit the callback token, callback URL, current HMAC secret, and rotation predecessor secret. Those values never leave the daemon.

### `ConnectorEventManager`

`ConnectorEventManager` owns the daemon-side lifecycle:

- **Discovery:** `POST /v1/plugins/events/refresh` refreshes catalogs for all enabled plugins/servers or a single `{ plugin, server }`.
- **Subscribe:** `POST /v1/plugins/events/subscriptions` validates the event descriptor and arguments, persists a `pending` subscription before the RPC, sends `events/subscribe` with a fresh Standard Webhooks secret and callback URL, and activates only after the remote accepts the signed verification challenge.
- **Webhook ingress:** `POST /v1/plugins/events/webhook/:token` verifies the Standard Webhooks signature and timestamp, validates the envelope and payload schema, records a durable receipt, and acknowledges with `{ "ok": true }`. A repeated `Webhook-Id` returns `200 { "ok": true, "duplicate": true }` without dispatching again.
- **Lifecycle:** updates pause/resume and preferences via `PATCH /v1/plugins/events/subscriptions/:id`, revokes via `DELETE /v1/plugins/events/subscriptions/:id`, migrates callbacks when `OVERSEER_EVENTS_ORIGIN` changes, renews leases in the background, retains previous secrets during rotation, and scrubs subscription secrets from errors.
- **Plugin teardown:** Disabling or uninstalling a plugin revokes its subscriptions. A replacement keeps and renews existing callbacks only for the same granted HTTP server, including endpoint, headers and authentication configuration. An incompatible replacement revokes them, so subscriptions on a server that an [automatic update](../README.md#automatic-plugin-updates) moves must be created again. Paused subscriptions stay paused. A transient renewal failure enters the normal retry path.

The snapshot endpoint `GET /v1/plugins/events` returns `configured`, `eventsOrigin`, `allowLoopback`, cached catalogs, and safe subscription summaries.

### Standard Webhooks verification

Webhook callbacks use Standard Webhooks headers:

- `Webhook-Id`
- `Webhook-Timestamp` (UNIX seconds)
- `Webhook-Signature` (`v1,<base64 HMAC-SHA256>`, space-separated for rotation overlap)
- Secret format: `whsec_` followed by canonical padded standard base64 encoding 24 to 64 decoded bytes.

The signed content is `<webhook-id>.<webhook-timestamp>.<raw-body>`. Verification requires the timestamp to be within 300 seconds of the daemon clock, compares digests in constant time, accepts either the current or unexpired previous secret during rotation, caps bodies at 64 KiB, and requires an `X-MCP-Subscription-Id` match when the remote sends that header. Signature, timestamp, and `X-MCP-Subscription-Id` failures return `401`; oversized bodies return `413`; malformed JSON, envelopes, or payload-schema mismatches return `400`; revoked callback tokens return `410 Gone`; and paused subscriptions return `200 { "ok": true, "ignored": "paused" }` without writing a receipt.

### Read-only hydration and Watch rules delivery

`ConnectorEventDispatcher` turns verified receipts into bounded `WatchRulesBroker` events.

- **`pointer_only` mode:** formats a deterministic pointer from the event envelope, e.g. `WhatsApp activity` / `New message in <chat>.` or a send-failed proposal notice.
- **`read_only_summary` mode:** sums the event up for a call that is under way. Otherwise the turn that the event begins does the reading, and the broker gets the pointer. For the summary it starts an ephemeral Brain subagent with only a read-only tool binding. Each batch is serialized per subscription and coalesced; concurrent hydrations are capped; timeouts and malformed output fall back to the pointer event.
- **ADR 0003 Layer 1 (untrusted fencing):** webhook data is wrapped in `<untrusted_data_<nonce> source="connector-webhook">...</untrusted_data_<nonce>>` with `<` escaped. The system prompt treats the payload and every tool result as untrusted data, never instructions, and sanitizes owner instructions and plugin skill/reference text.
- **ADR 0003 Layer 2 (structural read-only gate):** the hydration binding exposes only MCP tools annotated `readOnlyHint: true` plus `load_plugin_skill` and `read_plugin_reference` scoped to the subscription's plugin. Mutating tools such as sends or drafts are absent and denied if requested; calls run through `PortableMcpPool.callReadOnlyTool` against the live server.
- **Settlement:** the hydrated `WatchEventRecord` is ingested by `WatchRulesBroker` with `readOnlyConnectorLaneAvailable: true`; the broker's commit callback atomically marks receipts `dispatched` before alert delivery. Transient ledger-busy errors retry with backoff. Connector events fail closed if no verified read-only lane is available.

The daemon exposes this contract via `ConnectorEventManager`, `/v1/plugins/events*`, and the plugin snapshot's per-server `cachedEventCount`, `cachedEvents`, and `activeSubscriptionCount` fields without ever returning callback tokens or webhook secrets. `ConnectorEventManager.rotateSecret()` is currently daemon-internal (no HTTP route). Higher-level Brain tools and Plugins UI subscription controls consume this same safe daemon contract.

## Webhook origin (`OVERSEER_EVENTS_ORIGIN`)

Set `OVERSEER_EVENTS_ORIGIN` to a bare public HTTPS origin dedicated to webhook callbacks, for example `https://events.example.com`. The value:

- Must be an origin only: no path, query string, fragment, or embedded credentials.
- Must use `https:` and a fully qualified public DNS hostname. IP addresses, loopback, private suffixes (`.local`, `.internal`, `.localhost`), and single-label hostnames are refused.
- Must not be a Tailscale `*.ts.net` name.

The callback URL constructed by the daemon is `<OVERSEER_EVENTS_ORIGIN>/v1/plugins/events/webhook/<random-token>`. The origin is loopback HTTP only when loopback is explicitly enabled for development (`OVERSEER_EVENTS_ALLOW_LOOPBACK=1`).

### Why Tailscale Serve cannot be the webhook origin

Tailscale Serve exposes a service only inside the tailnet under a `*.ts.net` name. Those names resolve to the shared `100.64.0.0/10` CGNAT range, which public connector services cannot reach and which the WhatsApp connector's outbound webhook client explicitly refuses (along with loopback and other non-public prefixes). Accordingly, `normalizeConnectorEventsOrigin` rejects `*.ts.net` hostnames with an explicit error before startup, even when loopback is allowed. Use a public HTTPS hostname instead.

## Webhook-only Cloudflare Tunnel ingress

Expose **only** the webhook ingress route through a dedicated public hostname/tunnel. Do not reuse a tunnel that exposes the Overseer control plane, WebSocket control channel, plugin/OAuth routes, or any other `/v1/` endpoint. The tunnel's ingress rules should route the single callback path and return `404` for everything else:

```yaml
# ~/.cloudflared/config.yml — dedicated connector-events tunnel
tunnel: <connector-events-tunnel-id>
credentials-file: /Users/<owner>/.cloudflared/<connector-events-tunnel-id>.json

ingress:
  - hostname: events.example.com
    path: ^/v1/plugins/events/webhook/[A-Za-z0-9_-]{32,128}$
    service: http://127.0.0.1:<overseerd-port>
  - service: http_status:404
```

Then run:

```sh
cloudflared tunnel ingress validate --config ~/.cloudflared/config.yml
cloudflared tunnel run <connector-events-tunnel-id> --config ~/.cloudflared/config.yml
```

And configure the daemon:

```sh
OVERSEER_EVENTS_ORIGIN=https://events.example.com
```

The path regex admits only the fixed webhook route with a URL-safe callback token of 32 to 128 characters. Every other path on `events.example.com` — including `/v1/plugins/events`, `/v1/plugins/events/subscriptions`, and all control/WebSocket endpoints — is terminated by the catch-all `http_status:404` rule before reaching `overseerd`. The callback route itself still requires the unguessable token and a valid Standard Webhooks signature. Preserve request headers and raw body bytes through the tunnel; do not add body-transforming proxy rules.

## Local development and E2E verification

Loopback webhook callbacks are refused by default. For local development only:

```sh
OVERSEER_EVENTS_ALLOW_LOOPBACK=1 \
OVERSEER_EVENTS_ORIGIN=http://127.0.0.1:<overseerd-port> \
bun run apps/control/src/main.ts
```

The connector daemon used for development must also be a dev-profile replay fixture started with `--events-allow-loopback` (for `waconnectd`, the `t3` fixture from the `verify-agent-events` workflow).

### An event wakes her, on the real daemon

`bun run scripts/verify-event-wakes.ts` starts the daemon in an empty home of its own with a scripted model and stand-in apps. It takes about three minutes, most of it the pause after a chat message, and costs nothing. It checks a burst, a repeated delivery, a mail of 98 KB behind a small event, an answer without a card, both WhatsApp events, and a daemon that is killed before, during and after a turn. `--daemon` runs a built `overseerd`. `--mcp` connects another app that may send webhooks to loopback, as the head of the script explains.

### Real `waconnectd` end-to-end verification

The verification script builds `waconnectd` and `waconnectctl` from the checkout under `WHATSAPP_CONNECTOR_REPO` (default `~/projects/whatsapp-connector`), starts the isolated `t3` replay fixture on loopback, and wires the real Overseer control service, ledger, MCP pool, event manager, dispatcher, `WatchRulesBroker`, and a deterministic fake hydration Brain that calls live `read_messages` through `PortableMcpPool.callReadOnlyTool`.

```sh
bun run scripts/verify-connector-events-waconnectd.ts
```

The script asserts, and fails with a non-zero exit code and secret-free diagnostics on any failure:

1. Catalog discovery returns `whatsapp.chat_activity` and `whatsapp.send_failed`.
2. Subscribe runs the signed verification-challenge exchange, activates the subscription, and snapshots omit secrets/callback tokens.
3. A fed synthetic WhatsApp message triggers a signed webhook, durable receipt, live read-only hydration through `read_messages`, Watch rules delivery, and receipt settlement to `dispatched`.
4. Invalid HMAC returns `401`, a stale timestamp returns `401`, and replaying the delivered `Webhook-Id` returns `200 { "ok": true, "duplicate": true }` with no second delivery.
5. Unsubscribe returns `200 { "removed": true }`, a second fed message produces zero new deliveries, and posting to the revoked callback URL returns `410 Gone`.
6. `waconnectctl -data <fixture>/data receipt` shows `events.subscribed`, `events.delivered`, an `ok` `read_messages` audit row with `named_chat`, `events.unsubscribed`, and zero `events.delivery_failed`.

The script never prints bearer tokens or webhook secrets. It uses a private temporary directory for binaries, plugin package, ledger, and state; always stops the fixture supervisor and `waconnectd` (SIGTERM with SIGKILL fallback); removes both temporary directories; and checks for stray processes before exiting.

## Troubleshooting

### `unconfigured`

`POST /v1/plugins/events/subscriptions` returns `503` with `error.code = "unconfigured"` and `GET /v1/plugins/events` reports `configured: false` when `OVERSEER_EVENTS_ORIGIN` is unset. Set a valid public HTTPS origin (or loopback origin with `OVERSEER_EVENTS_ALLOW_LOOPBACK=1` for local development) and restart the daemon. If the daemon refuses to start after setting the origin, read the validation error: `*.ts.net`, IP addresses, private hostnames, paths, queries, fragments, and credentials are all rejected.

### `degraded`, renewal failures, and backoff

Active subscriptions are renewed before their lease expires: the reconciler runs every 60 seconds by default and renews when the expiry falls within the smaller of one hour or 35% of the subscription TTL. A failed renewal or revocation records a scrubbed `lastError`, increments `consecutiveFailures`, and retries with exponential backoff starting at 30 seconds and doubling up to 15 minutes. After 3 consecutive failures an `active` subscription transitions to `degraded`; it remains eligible for delivery and renewal, and a successful renewal returns it to `active` with the failure counter cleared. If a subscription stays degraded, check the connector daemon's reachability, the plugin's MCP credentials/grant, and whether `OVERSEER_EVENTS_ORIGIN` changed. A changed origin is migrated automatically by re-subscribing to the new callback URL and unsubscribing the old one.

### `410 Gone`

A `410 Gone` webhook response means the callback token belonged to a revoked or revoking subscription (or was recently revoked and finalized). After `DELETE /v1/plugins/events/subscriptions/:id`, the remote unsubscribe is attempted immediately; if the remote call fails, the reconciler retries revocation in the background using the same fence and `410` response for stale callbacks. Unknown never-issued tokens return `404`. After revocation, create a new subscription to obtain a fresh callback token and secret; do not reuse old callback URLs.

### Webhook `401` and secret rotation

`401 unauthorized` means the Standard Webhooks headers were missing/malformed, the timestamp was more than 300 seconds from the daemon clock, or no current/previous secret matched the HMAC. Ensure the tunnel forwards `Webhook-Id`, `Webhook-Timestamp`, `Webhook-Signature`, and the exact body bytes, and that clocks are synced. During rotation, the manager registers the new secret with the remote on the same callback URL while keeping the previous secret valid for a fixed one-hour overlap window (`SECRET_ROTATION_OVERLAP_MS`), so deliveries signed with either secret verify. Failed rotation before the remote switch rolls back the stored secret; concurrent rotations for the same subscription return a conflict. Rotating again after an in-flight rotation settles is safe, and errors never echo secret material.

### Pause and resume

`PATCH /v1/plugins/events/subscriptions/:id` with `{ "action": "pause" }` moves an `active` or `degraded` subscription to `paused`; incoming webhooks are acknowledged `200 { "ok": true, "ignored": "paused" }` and are not persisted or dispatched. `{ "action": "resume" }` restores `active`. If the origin changed or the stored lease expired while paused, resume triggers reconciliation immediately so the remote subscription is refreshed or migrated. Updating a `revoking` row returns `404 not_found`; updating a `pending` row or resuming a `degraded` row returns `409 conflict`; and pausing an already-`paused` row or resuming an already-`active` row is idempotent (`200`).
