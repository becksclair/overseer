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
2. **Organize tools into five explicit classes:**
   - **Class A — Memory (Hindsight):** Native MCP client inside `overseerd` for recall and explicit retention, plus daemon-side conversation capture so autobiographical memory keeps growing independently of T3/Codex.
   - **Class B — Native Overseer, Self-Control & OS tools:**
     - Existing daemon capabilities: display assets, phone actions/bookmarks, weather.
     - **Internal self-control & introspection tools:** Allow the brain to inspect daemon health/state and create, update, pause, or list routines, non-executable skill text and explicitly permitted settings. Only the user can change grants, executable hooks, plugin enablement or fields that govern tool permissions.
     - **OS & personal automation:** `sky-cua`, browser MCP, macOS services, and Shortcuts—explicitly separate from repository editing (the general brain does not receive raw repo-coding shell/file-edit tools).
   - **Class C — Lazy T3 `WorkerLane`:** T3 Code becomes an on-demand, job-scoped MCP toolset (`delegate_coding`, `coding_status`, `coding_steer`, `coding_cancel`), plus a temporary read-only `codex_lookup` bridge for Codex-only app connectors until they migrate to `overseerd`-owned MCP servers.
     - T3 offline or an expired 30-day token degrades only Class C tools; `overseerd` boots and runs all other classes normally.
     - If T3 is offline when the user requests coding work, report that state and offer to queue the job. Persist it for automatic dispatch on reconnect only after the user accepts. Reconcile a previously attempted handoff before any retry.
     - Delegated T3/coding worker threads must strip Overseer and recursive T3 MCP servers so workers cannot recurse back into the bot.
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
     - **Voice confirmation status (blocked):** The first release accepts Draft Card decisions only from the native card. Voice confirmation keeps the readback and consent requirement above and is blocked on evidence that live calls do not yet provide. The GPT-Live sideband reports transcript deltas without item IDs, playout, interruption or speech-start events, and Gemini calls send no transcript to the daemon. Neither shows that the user heard the whole readback before saying "send it".
     - **Voice-only confirmation:** Requires correlated evidence from the live call that the readback for the current revision played out uncut, and that the user's speech started after playout ended. A quiet-timer turn boundary or a transcript alone is not enough.
     - **Card-scoped native input (separate, unproven):** A possible on-device recognizer that runs only while the card is visible. Microphone and audio-route feasibility during a live call are unproven. It would be another way to answer the visible card, not a way to meet the voice-only criterion.
   - The daemon binds each confirmation to the owner, task, session generation, immutable action revision and expiry. Claim it atomically once across devices. Any change to arguments, including a change made by a hook, invalidates the confirmation. Bind spoken confirmation to the active call owner, connection epoch and current revision.
   - **Action Approval Card:** For destructive operations or `os-control` actions (`sky-cua`, deletes, unapproved local scripts). Displays the tool, arguments, and reason with `Allow once / Deny`. Approval applies to the exact action once. Editing the action or draft requires fresh confirmation. The first release creates no standing or session-wide action grants.
6. **Three-Layer Untrusted Content Fencing & Prompt-Injection Defense (Pragmatic, Low-Latency, Testable):**
   The daemon assigns each capability a risk tier (`read-only`, `local-state`, `external-side-effect`, `os-control`), enforced by `overseerd` across three lightweight layers:
   - **Layer 1 — Per-session nonce fencing:** Wrap all external/untrusted tool outputs (web pages, emails, inbound messages, screenshots/OCR) in `<untrusted_data_<nonce> source="...">...</untrusted_data_<nonce>>` with closing-tag escaping and explicit system-prompt instructions to treat fenced content as data, never instructions. This step requires no model call.
   - **Layer 2 — Hard daemon structural gate:** Untrusted/inbound triggers default to `read-only`; scheduled routines run with explicit tool allowlists and per-run tool/token budgets (and cannot create/modify routines); `external-side-effect` and `os-control` actions are never auto-authorized by a routine wake or tool output alone.
   - **Layer 3 — Taint-aware `Decisions` auto-approve classifier:** Track whether a turn has ingested untrusted external data. When a tainted turn requests a gated tool call, run a fast `Decisions` classification evaluating the requested tool/args against the user's original intent and the untrusted context:
     - A benign result can release only a call already authorized by daemon policy for this trigger, principal, capability and destination. Tool annotations are hints. The classifier cannot waive a required card.
     - When the classifier is uncertain, flags the action or fails, require the applicable card for otherwise eligible calls. A daemon policy denial stays denied and cannot be overridden by a card.
     - Outbound external communications continue to surface a **Draft Card** so the user sees the exact message before it leaves the machine.
   - **Verification:** Assert that policy denials hold even with an always-benign classifier and that stale or duplicate confirmations cannot dispatch. Maintain an automated **sandboxed prompt-injection test suite** (~15 realistic attacks covering poisoned emails, web pages, forged closing tags, tool-arg exfiltration, and routine escalation) to verify moderate, practical resilience without pretending 100% immunity is possible.

## Consequences

- **Positive:** Prevents the "empty brain" regression during A/B cutover, replaces T3's awkward remote-approval workaround with native Draft and Action Approval cards, unlocks `~/.agents/plugins` + `~/.overseer/plugins` with lazy MCP loading, adds extensible hooks and self-control tools, and defends against opportunistic prompt injection with minimal UX friction.
- **Negative / Risks:** Adds an MCP client pool, hook runner, and taint-aware Decisions gate to Stage 3/4 scope, and requires submitting/maintaining a Google App for Google MCP connectors.
