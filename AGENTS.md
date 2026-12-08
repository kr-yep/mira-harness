# AGENTS.md — Mira Harness

Rules for contributors and coding agents working in this repository. [README.md](README.md) explains what Mira is.

Stack: TypeScript on Node 22 with `--experimental-strip-types`, the Pi SDK (`@earendil-works/pi-*`), `node:sqlite`, and a lightweight Rust Windows launcher in `crates/mira-launcher/`.

## Core protections that must stay

Do not weaken these, and do not build unnecessary ceremony around them:

1. **Privacy mode filtering** (`src/runtime/privacy/`).
2. **Subscription quota reserve** (`src/runtime/usage/quota-reserve.ts`, default 20%, owner-adjustable live from the web UI or `quotaReservePercent` in host config). No paid fallback, no purchases, no resetting usage.
3. **Local model zero-egress:** Local model containers run only on an `--internal` Docker network behind a loopback-only proxy.
4. **No writes outside the workspace.**
5. **Credentials never leave the machine.**
6. **User files are never deleted.**
7. **A request with an unknown outcome is never resent blindly.**

## Design & style

- **Cross-vendor review:** Each written-back result gets one verdict from another vendor (same-vendor is last resort and labelled). Plain chat replies are not reviewed.
- **Correctness over hashes:** Hash comparisons only prove a copy/refactor changed nothing; verify behavior with known-answer checks or real runs.
- **Backward compatibility:** Stored conversations and data must stay readable after code, policy, or settings changes.
- **Short, plain prompts:** Keep text Main sees (`config/agent-policy.json`, `src/runtime/main/main-tool-protocol.ts`, `src/runtime/main/persona.ts`) concise and remove unused features.

## Checks

- While working: `npm run test:affected`. Before a commit: `npm run typecheck`, `cargo check` (if touching `crates/`), and `npm test`.
- Offline tests use fake models (logic only). For changes to Main's prompts or inference protocol, also report what a real run against a live model showed.
