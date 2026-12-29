# Architecture Decision Records (ADRs)

Architectural decisions governing Overseer's evolution from a T3-coupled voice wrapper into an independent, general-purpose personal bot runtime (`overseerd`).

## Status legend

- **Proposed**: Drafted for design review; not yet frozen for implementation.
- **Accepted**: Reviewed and approved as binding architecture.
- **Superseded**: Replaced by a later ADR (linked in the header).

## Index

| ADR                                                  | Title                                                                 | Status   | Decision date |
| ---------------------------------------------------- | --------------------------------------------------------------------- | -------- | ------------- |
| [0001](0001-owned-brain-on-pi-and-bun.md)            | Owned Brain Substrate on Pi, Bun Native Primitives, and Zod           | Accepted | 2026-12-01    |
| [0002](0002-model-routing-and-fail-closed-auth.md)   | Provider-Agnostic Model Routing, Tandems, and Fail-Closed Auth        | Accepted | 2026-12-01    |
| [0003](0003-tool-plane-mcp-and-portable-plugins.md)  | Unified Tool Plane, Approvals, Fencing, Hooks, and Portable Plugins   | Accepted | 2026-12-01    |
| [0004](0004-durable-routines-and-daemon-topology.md) | Durable Bot Clock, Routines, Watch Rules, and Desktop/Remote Topology | Accepted | 2026-12-01    |
| [0005](0005-one-continuous-conversation.md)          | One Continuous Conversation, Call Cards, and Unprompted Help          | Accepted | 2026-12-25    |
| [0006](0006-persistent-objectives.md)                | Persistent Objectives                                                 | Accepted | 2026-12-25    |
| [0007](0007-one-kate-on-calls.md)                    | One Kate on Calls, One List of Requests                               | In part  | 2026-12-29    |

## Related documents

- [Harness Migration Roadmap](../architecture/harness-migration-roadmap.md) — Phased cutover plan, parallel tracks, and exit gates.
- [Minimal Agent Harness, Spike 0](../spikes/minimal-agent-harness-2026-11-29.md) — Empirical evidence for Pi `1.6.0` on Bun `1.4.5`, compiled binary packaging, fail-closed auth, and Ollama Cloud latency.
- [Operator Control Runtime](../architecture/operator-control-runtime.md) — Current implemented control/voice/ledger boundary.
