# AGENTS.md — Mira Harness

Rules for coding agents and contributors working in this repository. [README.md](README.md) explains what Mira is.

Stack: TypeScript on Node 22 with `--experimental-strip-types`, the Pi SDK (`@earendil-works/pi-*`), `node:sqlite`, and a lightweight Rust Windows launcher in `crates/mira-launcher/`.

## Protections that must stay

Do not weaken these, and do not build ceremony around them:

1. Privacy mode filtering (`src/runtime/privacy/`).
2. Every subscription send keeps a reserve of each quota window for the user (default 20%, host setting `quotaReservePercent`; `src/runtime/usage/quota-reserve.ts`). No paid fallback, no purchases, no resetting usage.
3. A local model container should have no internet access (an internal Docker network behind a loopback-only proxy).
4. No writes outside the workspace.
5. Credentials never leave the machine.
6. User files are never deleted.
7. A request with an unknown outcome is never resent blindly.

Other design rules:
- Cross-vendor review: each written-back result gets one verdict from another vendor. When a reviewer is unavailable the next vendor reviews; a same-vendor review is the last resort and is labelled as such. Chat replies are not reviewed.
- Main keeps the model the user names and chooses by task, never by price.

## Style of the code and of Main's text

- No hashes, receipts or "evidence" fields as a substitute for correctness. A hash comparison only shows that a copy or refactor changed nothing; to show something works, run a known-answer check or a real run.
- Stored conversations and data must stay readable after code, policy or settings changes. Never add a check that locks out old data because a fingerprint changed.
- Text Main sees (system prompt, tool descriptions, tool results) is short and plain. Main's rules live in `config/agent-policy.json` and `src/runtime/main/main-tool-protocol.ts`.
- Remove features nobody uses instead of maintaining them.

## Checks

- While working: `npm run test:affected` (tests whose imports reach a changed file). Before a commit: `npm run typecheck`, `cargo check`, and full `npm test`.
- Offline tests use fake models, so they verify harness logic only. For a change to Main's text, model protocol or behaviour, also run a real inference check against a live local model (`qualification/cli/real-main-run.mjs`).
- Report what was checked and what it showed, in plain words, and state what was not run.
