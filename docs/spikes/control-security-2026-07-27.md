# Control authentication spike — 2026-07-27

## Passed

The self-contained Bun/SQLite/WebSocket harness in `spikes/control-security.ts` proved:

- loopback-only daemon binding;
- one-time pairing-code consumption;
- random per-device bearer credential issuance;
- stored token hashing rather than plaintext persistence;
- authentication before WebSocket upgrade;
- exact Origin rejection before upgrade;
- authenticated WebSocket messaging; and
- immediate device-token revocation for subsequent connections.

The harness prints only booleans and HTTP outcomes, never pairing codes or bearer credentials.

## Deployment boundary still open

The machine already uses Tailscale Serve for unrelated loopback services, but no Overseer route was created because deployment is outside this spike. Production still needs a dedicated HTTPS/WSS route, application pairing persistence in the control database, connection closure on revocation, and an explicit decision about whether Funnel must be forbidden for the Overseer listener.
