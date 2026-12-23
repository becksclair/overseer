# ADR 0003: Unified Tool Plane, Approvals, Fencing, Hooks, and Portable Plugins

- **Status:** Accepted
- **Proposed:** 2026-11-29
- **Accepted:** 2026-12-01
- **Evidence:** [Minimal Agent Harness, Spike 0](../spikes/minimal-agent-harness-2026-11-29.md), `apps/control/src/runtime.ts`, `packages/t3-operator/src/index.ts`

## Context

Overseer's current utility comes from the capabilities attached to its T3 Codex thread: Hindsight memory capture, Codex-hosted personal connectors (Gmail, Calendar, Contacts, Drive, Fastmail, Obsidian, WhatsApp), `quietPrepPrompt` background lookups, and T3 project delegation.

Moving the brain into `overseerd` requires building the tool plane in parallel so the owned brain is immediately useful, while seizing the opportunity to redesign approvals, hooks, and untrusted-content fencing without T3's historical constraints.

Additionally, the late-2026 agent ecosystem has converged on portable plugin directories—the open **Agent Plugins** specification (`plugin.json`), **Cursor Plugins** (`.cursor-plugin/plugin.json`), and **OpenAI/Codex Plugins** (`.codex-plugin/plugin.json`)—sharing standard `skills/*/SKILL.md` and `mcp.json` / `.mcp.json` layouts alongside vendor-specific extensions.

## Decision

1. **Design and build the tool plane in parallel with the brain loop.**
   Open the first opt-in trial after a real read-only lookup, an approval-backed effect, Hindsight recall and a final voice callback pass. Complete the other Stage 3 tools during the trial. Changing the default requires a separate decision after real use. All tool and manifest contracts are validated with **Zod** (ADR 0001).
   - **Stage 3 default switch update (2026-12-15):** Brain is now the global default driver for new generations and Reset; existing pinned T3/Brain generations keep their recorded driver, explicit T3 overrides remain honored, and on-demand stock T3 coding delegation continues unchanged on Brain generations.
2. **Organize tools into five explicit classes:**
   - **Class A — Memory (Hindsight):** Native MCP client inside `overseerd` for recall and explicit retention, plus daemon-side conversation capture so autobiographical memory keeps growing independently of T3/Codex.
   - **Class B — Native Overseer, Self-Control & OS tools:**
     - Existing daemon capabilities: display assets, phone actions/bookmarks, weather.
     - **Internal self-control & introspection tools:** Allow the brain to inspect daemon health/state and create, update, pause, or list routines, non-executable skill text and explicitly permitted settings. Only the user can change grants, executable hooks, plugin enablement or fields that govern tool permissions.
     - **OS & personal automation:** `sky-cua`, browser MCP, macOS services, and Shortcuts—explicitly separate from repository editing (the general brain does not receive raw repo-coding shell/file-edit tools).
   - **Class C — On-demand T3 coding:** Only the owning admin desktop's typed Brain requests can use `delegate_coding`, `coding_status`, `coding_steer` and `coding_cancel`. The [opt-in configuration](../../README.md#delegate-coding-to-stock-t3) selects one project with a separate workspace, provider instance and model on the operator's existing T3 connection.
     - Trust stock T3 to run the job with `full-access`. Its normal harness, shell and configured connectors are available. Overseer controls job admission and ownership. It neither confines file access to the project nor approves individual edits. External actions still require the applicable grants.
     - Bind recovery and cancellation to the original session, generation, T3 sign-in and target. Reset cancels outstanding work. Hand changed bindings and unfinished restricted jobs to the owner for manual resolution without replay. Treat results as untrusted data.
     - T3 outages and expired credentials leave the rest of Brain available. Queue offline work only with the user's consent. Reconcile any attempted handoff before retrying on the same binding.
     - Keep read-only observation and connector lookup separate. A future `codex_lookup` bridge requires an enforced read-only boundary.
   - **Class D — Owned Personal Connectors (including a verified Google App):** Migrate personal connectors (Google Calendar/Gmail/Drive/Contacts via a properly submitted **Google App** to eliminate preview reauth churn, plus Fastmail, Obsidian, WhatsApp) into `overseerd`-owned MCP servers.
   - **Class E — Portable Agent Plugins & External MCP Servers:** Unified plugin/MCP loader discovering plugins from **`~/.agents/plugins`** and **`~/.overseer/plugins`** (with future import helpers for other harnesses).
3. **Portable plugin compatibility & lazy MCP connection:**
   - **Supported manifests:** Root `plugin.json` (Agent Plugins spec), `.cursor-plugin/plugin.json`, and `.codex-plugin/plugin.json`, discovered via `Bun.Glob`, parsed with `Bun.YAML`/`Bun.TOML`/JSON, and validated via **Zod**.
   - **Supported portable components:** `skills/*/SKILL.md`, `mcp.json` / `.mcp.json` (stdio + Streamable HTTP), `commands/`, opt-in `rules/`, and lifecycle `hooks`.
   - **Lazy MCP connection:** Plugin and external MCP servers connect lazily on first tool call (with cached tool metadata where available) only after the user enables that executable or remote endpoint. Discovery reads manifests without starting a process or contacting a server. Changes to the enabled executable, remote endpoint or permission-bearing tool schema invalidate enablement and pending approvals for that capability.
   - **Explicitly ignored components:** Closed vendor-hosted extensions (e.g., `extensions.com.openai`, closed cloud-OAuth apps, proprietary IDE UI hooks) that Overseer cannot access; logged as diagnostics rather than failing the plugin.
4. **Configurable lifecycle hooks:**
   - Support hooks registered either by a plugin or manually by the user in Overseer's config (executing local scripts on lifecycle events such as `turn:before`, `tool:before`, `tool:after`, `routine:before`, `routine:after`, `turn:after`).
   - User-configured scripts run as trusted; plugin-supplied hook scripts require explicit user enablement before execution.
5. **Two-Card Native Approval UX (replacing T3-bound permission prompts):**
   Reads, memory, and reversible local work run silently. Higher-risk actions use two structured native cards across macOS Desktop and Android:
   - **Draft Card:** For outbound external communications (email, Slack, WhatsApp, etc.). Displays exact recipient, subject or channel, and body with `Send / Edit / Cancel`. Once the evidence below exists, saying _"send it"_ by voice while the card is visible will confirm that exact draft once. On a watch or headset call without evidence that the current draft was displayed to the user, read back the recipient, subject or channel where applicable, and exact message, then wait for fresh confirmation. An earlier “send it” cannot confirm a later readback.
     - **Voice confirmation status (blocked):** The first release accepts Draft Card decisions only from the native card. Voice confirmation keeps the readback and consent requirement above and is blocked on evidence that live calls do not yet provide. The GPT-Live sideband reports transcript deltas without item IDs, playout, interruption or speech-start events. Neither shows that the user heard the whole readback before saying "send it".
     - **Voice-only confirmation:** Requires correlated evidence from the live call that the readback for the current revision played out uncut, and that the user's speech started after playout ended. A quiet-timer turn boundary or a transcript alone is not enough.
     - **Card-scoped native input (separate, unproven):** A possible on-device recognizer that runs only while the card is visible. Microphone and audio-route feasibility during a live call are unproven. It would be another way to answer the visible card, not a way to meet the voice-only criterion.
   - The daemon binds each confirmation to the owner, task, session generation, immutable action revision and expiry. Claim it atomically once across devices. Any change to arguments, including a change made by a hook, invalidates the confirmation. Bind spoken confirmation to the active call owner, connection epoch and current revision.
   - **Action Approval Card:** For destructive operations or `os-control` actions (`sky-cua`, deletes, unapproved local scripts). Displays the tool, arguments, and reason with `Allow once / Deny`. Approval applies to the exact action once. Editing the action or draft requires fresh confirmation. The first release creates no standing or session-wide action grants.
   - **Exception, reminders by voice (owner decision, December 2026):** On the owner's own voice call, `save_reminder` creates one private, one-off reminder without a card. A card needs a screen, which a call often does not have, and a reminder reaches nobody but the owner, who hears what was saved and can delete it.
     - It covers creating a one-off reminder and nothing else. Recurring reminders, moving, pausing or deleting existing ones, and anything that reaches another person keep their cards or stay unavailable.
     - The daemon offers it only to a job the owner delegated from their own app call. Phone-line calls, unlocked or not, and every untrusted trigger never receive it. There is no speaker check on an app call ([#274](https://github.com/becksclair/overseer/issues/274)), so recognizing that someone else in the room is asking is left to the model.
     - Outside content read earlier in the job does not block it. "Check when the vet closes and remind me an hour before" is a legitimate request. The tool tells the model that text it read is not a request. The worst a misled model can do is add a private reminder.
     - The model interprets the words and passes a title, an instant with its offset and a time zone. Code refuses a time that has passed or an offset that is wrong for that zone at that time, and the result states whether anything was saved.
6. **Three-Layer Untrusted Content Fencing & Prompt-Injection Defense (Pragmatic, Low-Latency, Testable):**
   The daemon assigns each capability a risk tier (`read-only`, `local-state`, `external-side-effect`, `os-control`), enforced by `overseerd` across three lightweight layers:
   - **Layer 1 — Per-session nonce fencing:** Wrap all external/untrusted tool outputs (web pages, emails, inbound messages, screenshots/OCR) in `<untrusted_data_<nonce> source="...">...</untrusted_data_<nonce>>` with closing-tag escaping and explicit system-prompt instructions to treat fenced content as data, never instructions. This step requires no model call.
   - **Layer 2 — Hard daemon structural gate:** Untrusted/inbound triggers default to `read-only`; scheduled routines run with explicit tool allowlists and per-run tool/token budgets (and cannot create/modify routines); `external-side-effect` and `os-control` actions are never auto-authorized by a routine wake or tool output alone.
   - **Layer 3 — Taint-aware Decisions check.** Brain carries source labels from tool results, restored context, background updates and mixed batches into the host call. Only the daemon can use those labels. Classify an eligible action only when the verdict could allow it to proceed without a card.
     - In Stage 3 this applies to starting, steering or stopping a stock T3 job on an owning admin desktop after outside content. The [opt-in check](../../README.md#delegate-coding-to-stock-t3) sends the original bounded owner request, tool name, fixed argument metadata and source labels to OpenAI. Raw results, proposed text, images and files stay out of the classifier input. Require matching text, any existing job ID in the owner's request, and a confident aligned verdict. A further action needs its own native decision.
     - A coding card lives only for the pending call. Show the exact destination and arguments, recheck the owner, task, generation, connection and binding, and commit a single decision receipt. A receipt can acknowledge a repeated command but cannot authorize a second action. Watch removal pins the rule revision. A draft pins the full recipient, channel, subject and body. Both remain mandatory, as do reminder cards, with the exception below.
     - A benign result can release only a call already authorized by daemon policy for this trigger, principal, capability and destination. Tool annotations are hints. The classifier cannot waive a required card.
     - When the classifier is uncertain, flags the action or fails, require the applicable card for otherwise eligible calls. A daemon policy denial stays denied and cannot be overridden by a card.
     - Outbound external communications continue to surface a **Draft Card** so the user sees the exact message before it leaves the machine.
   - **Verification:** Assert that policy denials hold even with an always-benign classifier and that stale or duplicate confirmations cannot dispatch. Maintain an automated **sandboxed prompt-injection test suite** (~15 realistic attacks covering poisoned emails, web pages, forged closing tags, tool-arg exfiltration, and routine escalation) to verify moderate, practical resilience without pretending 100% immunity is possible.

## Consequences

- **Positive:** Prevents the "empty brain" regression during A/B cutover, replaces T3's awkward remote-approval workaround with native Draft and Action Approval cards, unlocks `~/.agents/plugins` + `~/.overseer/plugins` with lazy MCP loading, adds extensible hooks and self-control tools, and defends against opportunistic prompt injection with minimal UX friction.
- **Negative / Risks:** Adds an MCP client pool, hook runner, and taint-aware Decisions gate to Stage 3/4 scope, and requires submitting/maintaining a Google App for Google MCP connectors.
