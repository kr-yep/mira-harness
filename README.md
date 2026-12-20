# Mira Harness

**A local-first agent harness.** Mira is the layer around the models: the conversation loop, tools, memory, cross-vendor review, quota reserve and privacy filter. A local model drives the work; Claude, GPT and Gemini are called only when a task needs them — as workers, as reviewers from another vendor, or as seats in a discussion.

[中文說明](README.zh-TW.md) · [Ablation & benchmark results](docs/RESULTS.md) · MIT License

## Edge preview · opt in with `--edge`

Try a file search or a grouped CSV total in the same chat without spending a model call. Rust selects exact evidence, checks supported calculations and can route unresolved work to authorized local or cloud workers. Dream compares graded runs to decide when a shorter review is worth using. Omitting the flag keeps the existing Harness workflow.

In a fresh installation, Rust returned the expected line and both regional totals with **zero model calls**. A separate Qwen4 35B worker run selected both expected lines in 2.28 seconds with 377 local tokens. No cloud subscription was used in those checks. The [measurement notes](docs/RESULTS.md#edge-preview) distinguish these runs from an earlier three-task comparison.

**[Set up Edge and reproduce the checks](docs/EDGE.md)** · [繁體中文](docs/EDGE.zh-TW.md)

---

## What the harness does for the model

| | |
|---|---|
| **Local first** | The main model runs on your machine (tested on an RTX 3090 with Windows-native `llama.cpp b13171` + `ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF` `IQ3_S` on 40/40 GPU + `ngram-Q8_0` in RAM + `draft-mtp` and 192K `q8_0` KV at **172.5 tok/s** 64K decode / **173.1 tok/s** 19K / **98.8 tok/s** TS / **1.46s** 2-turn tool latency, `4,645 MiB` min free VRAM, 5/5 quality; also supports vLLM, zero-egress Docker loopback proxies, and keyless `openai-compatible` loopback engines such as **Strata**, **LM Studio**, and **Ollama**). Ordinary chat and local-capable tasks never leave the computer. |
| **Cross-vendor checks** | A file a model wants to write is reviewed by a model from *another* vendor first. Discussion mode lets top models from multiple vendors answer independently; the main model sees anonymous answers, so no seat can steer the others. |
| **Guard rails** | A configurable share of every subscription quota window is kept for you (default 20%). Privacy mode masks names, emails, phone numbers and keys before anything leaves the machine and restores them locally. Writes stay inside the workspace, user files are never deleted, and credentials never leave the machine. |
| **Recoverable** | Every model call is journalled in SQLite. A stopped turn resumes where it stopped; a request whose outcome is unknown is never resent blindly, so nothing is paid for twice. |
| **Interactive & extensible** | Real-time local SSE streaming with collapsible thinking, static-prefix prompt caching, web `/` slash commands (`/discuss`, `/plan`, `/review`, `/compact`) and one-click stuck-turn escalation, live task checklist (`update_steps`), inline workspace diff & one-click backup restore, `Ctrl+V` image paste with local `mmproj` vision, plus allowlisted credential-isolated local stdio MCP servers and extension-matched write hooks. |

Mira is also a personal assistant built on this harness: a web UI with conversations, workspaces, memory, reminders and an optional persona. The harness is what makes that assistant safe to leave running on your own subscriptions.

## Does it help? (ablation, small samples)

We removed one part at a time and measured against known answers. Each setting ran 1–3 times, so read these as directions, not proofs. Details: [docs/RESULTS.md](docs/RESULTS.md).

| Part | With it | Without it |
|---|---|---|
| Cross-vendor review before writing files | 0 wrong files written (27 runs) | 5 wrong files written (18 runs) |
| Discussion when the user asks for it | 222 / 222 correct | 529 / 555 correct (no discussion) |
| Privacy mode | 0 private items sent | every planted item sent |
| Reminder detection | 35 / 39 (39 / 39 after two fixes) | 18 / 39 |
| Simplified → Traditional Chinese fix | 0 simplified characters | 228 |
| Looking up older turns in long chats | details right (2 / 2) | 1 invented fact, 1 wrong year (2 runs) |

One honest negative: the local model almost never asks for help on its own. With the discussion tools available but not requested, it started a discussion 1 time in 222 questions and never consulted an advisor — even on the ~5% it got wrong.

## How much cloud usage it saves

Same three tasks, three runs each, cloud tokens counted from each provider's own usage report (measured with local `Qwen3.8-27B`).

| Task | Mira (local main) | Claude Code directly | Same harness, cloud main (GPT-6.1 Sol) |
|---|---|---|---|
| Two meeting-notes tasks (local-capable) | **≈2k** per task (one review) | ≈40k (6k new + 34k cache reads) | ≈66k (34k new + 32k cache reads) |
| Long currency calculation (hard) | 1 of 3 correct; ≈72k per run | 3 of 3 correct; ≈65k | 3 of 3 correct; ≈272k |
| Plain chat | 0 | – | all of it |

- On work the local model can handle, Mira used **about 70% fewer new cloud tokens** than Claude Code doing the same task (2.0k against 6.3k), at the same accuracy (6 / 6). Counting discounted cache reads as well, the saving is about 95% (2.0k against 40k).
- Once the hard task is included there is **no saving against Claude Code**: over all 9 runs Mira used more new tokens (124k against 77k). Against the same harness with a cloud main model, Mira still used about 73% fewer new tokens (124k against 454k).
- Totals over all 9 runs, cache reads included: Mira 229k (7 / 9 correct), Claude Code 438k (9 / 9), cloud main 1.21M (9 / 9).

## Quick start

Requirements: Node.js ≥ 22.19 and npm (Rust toolchain optional, only for building `crates/mira-launcher`). Windows is the primary tested platform. No model weights are included.

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
```

Create a profile **outside** the checkout, choosing how many main-model calls it may make and when the grant expires:

```powershell
# Local model behind a loopback endpoint (no internet egress for the model process/container is recommended)
# Supports Qwen4-35B-A3B (local-main, e.g. ISTA-DASLab IQ3_S + ngram-Q8_0 + draft-mtp, reasoning: low|high|xhigh|none)
# and Qwen3.8-27B (vLLM / llama.cpp, reasoning: medium|xhigh|none)
node --experimental-strip-types scripts/init-host.mjs --directory C:\mira-profile --provider local-openai --model local-main --thinking high `
  --base-url http://127.0.0.1:18020/v1 --context-window 196608 --max-tokens 32768 --max-calls 500 --expires-at 2027-01-01T00:00:00Z

# Or a cloud main model through an installed and signed-in Pi CLI
node --experimental-strip-types scripts/init-host.mjs --directory C:\mira-profile --provider openai-codex --model gpt-6.1-sol --thinking medium `
  --pi-cli <path to Pi's cli.js> --max-calls 200 --expires-at 2027-01-01T00:00:00Z
```

To use **Strata** (`Niko1221/Strata`), **LM Studio**, or **Ollama** instead of managed `llama.cpp` (useful for 8–16 GB GPUs such as an RTX 3070 running Strata packs, or 100B+ models on 24 GB GPUs), configure an external `openai-compatible` loopback endpoint — it runs keyless on loopback without `llama.cpp`-only `/apply-template` or `/tokenize`:

```json
// localMain in host config
"localMain": {
  "baseUrl": "http://127.0.0.1:8080/v1",
  "model": "local-main",
  "contextWindow": 131072,
  "maxTokens": 32768,
  "reasoning": "high",
  "sampling": "qwen4-official-v1",
  "streaming": true,
  "server": {
    "kind": "openai-compatible",
    "servedModel": "qwen4-35b-a3b:balanced"
  }
}

// localModelService in service config
"localModelService": {
  "backend": "external"
}
```

Then start the web UI with `npm run host -- start --config C:\mira-profile\host.json --access-file C:\mira-profile\access.json`.

Cloud workers, reviewers and discussion seats are added in the profile's `agentRoutes` and use your own Claude Code, Pi (OpenAI) or Antigravity (Gemini) sign-ins. Mira never buys anything, never switches to a paid fallback, and refuses a send when a quota cannot be read. Set `quotaReservePercent` in the profile to change the reserve.

A review or discussion route may list two models of one vendor, the usual one first and the strongest last; the main model uses the usual one and picks the strongest for a request where a mistake would be costly. Routes may name a model family (`openai-codex/sol@latest:high`, `gemini-neon@latest-xhigh`) and Mira resolves the newest listed version at startup.

Optional: OpenRouter models, as the main model or as workers, under a monthly cap you set (at most USD 50). They are used only where you configure them, never as an automatic fallback when a subscription runs low. A paid worker's context is compacted at a size set by the model's price.

## Layout

| Path | What |
|---|---|
| `src/runtime/` | The harness: main loop, journal, delegation, review, workspace, memory, privacy, usage, local & cloud providers |
| `web/`, `scripts/`, `extensions/` | Web UI, host/service entry points, Pi context extension |
| `config/` | Main's rules (`agent-policy.json`) and model cards |
| `crates/mira-launcher/` | Lightweight Windows Rust launcher (`Mira.exe`) |
| `test/` | Offline unit and integration tests with fake models — they verify logic, not model quality |
| `qualification/` | Real-run tools (need your own models and external profile) |

## Status and limits

A personal project, built and used daily on Windows with a local RTX 3090. It works well for that setup; other platforms and GPUs are less tested. Cloud routes depend on each vendor's CLI and subscription terms.

## Contributing

Help is welcome: bug reports, runs on other setups (Linux, macOS, other GPUs or local models), and pull requests.

- Read [AGENTS.md](AGENTS.md) first. It lists the protections that must stay (privacy filtering, quota reserve, no writes outside the workspace, credentials stay local, no blind resends) and the style rules.
- Before a pull request run `npm run typecheck`, `cargo check` (if touching `crates/`), and `npm test`. For changes affecting model prompts or inference protocols, also report what a real run showed.
- Never put keys, tokens or personal data in an issue, a log or a test fixture.
