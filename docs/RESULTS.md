# Ablation & benchmark results

## Edge preview

The locked Rust build and TypeScript check passed. Rust passed 77 tests. The full application suite passed 2,489 with zero failures and six skips on this Windows host (symlink privileges, process lifecycle and a missing optional Python environment). Build the release binary first to exercise the integration tests.

Tested on Windows with Node 22.23.2, a release build of `mira-edge` and a separate profile. The inputs below are synthetic. Each live check ran once. [Reproduction steps](EDGE.md) · [中文說明](EDGE.zh-TW.md).

| Check | Expected and observed | Measurement |
|---|---|---|
| Web chat → Rust search | West, 37 on line 3 | 27 ms, no model calls |
| Web chat → Rust aggregation | East 20, West 37 | 21 ms, no model calls |
| Web chat → local main | Returned only `ORBIT-372` | 27.035 s, 9,819 local tokens |
| Rust batch → two local worker calls | Allocation line 2 and delay line 1, no fallback | 2.282 s, 377 local tokens including 13 cached |
| Rust solver | Six feasible schedules, BA costs 5, CA costs 8, gap 3 | No model calls |

The first three times come from the workflow journal, excluding browser and polling latency. The batch timer includes the two worker calls, with 2.259 s spent in local inference. It used the worker adapter directly, outside the web chat. The separate Qwen4-35B-A3B cold start took 146.85 s. The model ran offline on a Docker internal network behind a loopback proxy. The host did not start, stop or bill a cloud provider. The cloud handoff and review tests used fixtures. These checks cover functionality, not a cloud savings estimate.

### Fresh profile regression

With no cloud seats configured, an ordinary planning request stayed local (29.756 s, 9,931 tokens). This checked routing only. A natural-language summary returned both correct regional totals (2.622 s, 3,481 local tokens). Explicit collaboration without a seat stopped in 38 ms without a model call or a write. This second session had a separate cold start of 130.04 s.

### Earlier controlled comparison

An earlier development build ran three held-out, structured tasks based on one software module. They covered configuration, evidence records and a constrained allocation problem. Each workflow got one attempt per task. Strict scoring compared 37 typed values to predeclared answers. No source material or private run logs are included here.

| Workflow | Correct | GPT uncached | Gemini uncached | Local total | Warm seconds |
|---|---:|---:|---:|---:|---:|
| Standalone Codex | 37/37 | 47,517 | 0 | 0 | 55.253 |
| Earlier Edge | 37/37 | 4,513 | 23,191 | 4,230 | 136.841 |
| Edge with Rust backfill | 37/37 | 4,528 | 18,045 | 4,108 | 120.666 |

Claude and OpenRouter accounted for zero task tokens. The shared cold start was 173.916 s. Uncached means total minus reported cache reads. The Codex run used a different model and read 206,592 cached tokens. On this sample, backfill Edge used 52.5% fewer uncached cloud tokens than standalone Codex and took 65.413 s longer. Compared with earlier Edge, the reduction was 18.5%, concentrated in the allocation task. Both other tasks used more cloud tokens. All scores were at the ceiling. This small comparison predates the public port and cannot establish a quality gain, a subscription discount or the effect on a different project.

## Original Harness results

The following sections cover the original workflow.

## 1. Ablation study (2026-11-30 to 2026-12-02)

Method: switch off one part of Mira at a time, keep everything else at the daily settings, and score against answers written down before the runs. Main model: local `Qwen3.8-27B` on vLLM unless stated. Runs used separate scratch folders, never daily data. Each setting ran 1–3 times, so these are directions, not proofs.

Evidence level: everything below is a real run with real models, except the reminder and Chinese-conversion checks, which are offline tests.

### Summary

| Part | Without it | Verdict |
|---|---|---|
| Cross-vendor review before writing | wrong files written: 0 (27 runs) → 5 (18 runs) | useful, and cheap (≈2k tokens per review) |
| Handing work to cloud agents | only the long calculation needs it | useful, but the local model uses it rarely (3 of 9 chances) |
| Memory | recall 10 / 9 / 10 → 5 / 9 / 0 when no other source exists | useful |
| Persona | blind preference 34 vs 24 for the persona | helps small talk; a neutral voice did better on substantive help |
| Reminder detection | 35 / 39 → 18 / 39 (39 / 39 after two fixes) | useful |
| Simplified → Traditional Chinese fix | 0 → 228 simplified characters | useful |
| Privacy mode | 0 → every planted private item sent | useful; masked items were restored intact |
| Looking up older turns | on: 2 / 2 right; off: 1 invented fact, 1 wrong year | keeps details right in long chats |
| Discussion mode | see below | useful when asked for; the model rarely asks by itself |

### Discussion mode

37 questions with known answers (dates, unit conversion, probability, counting), 3 runs per setting, 111 answers each.

| Setting | Cloud seats | Correct | Started help by itself |
|---|---|---|---|
| Local model alone | none | 106 | – |
| May consult an advisor | OpenAI, Gemini | 103 | advisor 0 times |
| same | + Claude | 107 | advisor 0 times |
| May start a discussion itself | OpenAI, Gemini | 107 | discussion 0 times |
| same | + Claude | 106 | discussion 1 time |
| User asks for a discussion | OpenAI, Gemini | **111** | – |
| same | + Claude | **111** | – |

- With a discussion: 222 / 222. Without: 529 / 555 (26 wrong, about 5%).
- The local model does not know when it is wrong, so the optional tools went unused; the four "may" settings behave like the model alone.
- Two seats and three seats were equally accurate on these questions; median time per question: 6 s alone, 70 s with two seats, 95 s with three.
- Scoring notes: one rule for the time-zone question was too narrow and was widened (2 answers changed to correct). For "today is Tuesday, what day is it in 1000 days", runs made on a Wednesday had the model correct the premise from the real clock; those 3 answers are counted wrong.

### Tasks: Mira against cloud-only

Three tasks with hidden graders: a 76-row multi-currency expense calculation, and two meeting transcripts to turn into action items. Three runs each.

| Setting | Passed |
|---|---|
| Mira (local main, review, delegation) | 7 / 9 |
| Mira without review | 7 / 9 (but 2 wrong files written) |
| Mira with only a local reviewer | 6 / 9 |
| Mira without delegation | 6 / 9 |
| Local model alone | 5 / 9 |
| Same harness with a cloud main model (GPT-6.1 Sol) | 9 / 9 |
| Claude Code (Sonnet 5.5) directly, no harness | 9 / 9 |

Every miss of the Mira settings with review or delegation was on the long calculation, where the local model ran out of output length or did not hand the work off. The local model alone also wrote two wrong meeting files.

### Cloud tokens

Counted from each provider's own usage report (Pi session usage, Antigravity usage, Claude Code `usage`). "New" is uncached input plus cache writes plus output.

| Task | Setting | Passed | New tokens per run | Cache reads per run | Total per run |
|---|---|---|---|---|---|
| Meeting notes (2 tasks) | Mira | 6 / 6 | 2.0k | 0 | **2.0k** |
| | Claude Code directly | 6 / 6 | 6.3k | 34k | 40k |
| | Cloud main | 6 / 6 | 34k | 32k | 66k |
| Long calculation | Mira | 1 / 3 | 37k | 35k | 72k |
| | Claude Code directly | 3 / 3 | 13k | 52k | 65k |
| | Cloud main | 3 / 3 | 83k | 189k | 272k |

All 9 runs: Mira 229k total (124k new), Claude Code 438k (77k new), cloud main 1.21M (454k new).

Reading it plainly: on work the local model can do, the harness spends about one review's worth of cloud tokens — about 70% fewer new tokens than Claude Code doing the same job (about 95% fewer counting cache reads), at the same accuracy. On work it cannot do, there is no saving yet, because the local model hands off too rarely and a Gemini review is expensive; over all 9 runs Mira used more new tokens than Claude Code (124k against 77k), though about 73% fewer than the same harness with a cloud main model. Plain chat with a local main model uses no cloud tokens at all. A two-seat discussion costs roughly 15k cloud tokens per question.

Token counts are not money: subscriptions bill by quota windows, and cache reads are discounted.

---

## 2. Local inference throughput (2026-12-09, RTX 3090 24 GB)

Measured on Windows 11 + WSL2 (`Ubuntu-24.04`) with a single RTX 3090 (24 GB VRAM) behind a zero-egress `--internal` Docker network and loopback nginx proxy (`98,304` context window, `-fa on -ctk q4_0 -ctv f16`, `per_layer_token_embd=CPU` pinned in host RAM):

| Model & runtime | Cold start | Multi-step math (zh-TW) | 1,024-tok TypeScript | VRAM used |
|---|---|---|---|---|
| `Qwen3.8-27B` W4A16 (vLLM) | ~60–90 s | ~36–48 tok/s | ~36–48 tok/s | ~22–23 GiB |
| `Cyber-Frost-35B` IQ4_XS (`llama.cpp` CUDA, no draft) | ~11 s | 107.61 tok/s | 111.76 tok/s | ~21.8 GiB |
| `Cyber-Frost-35B` IQ4_XS + DFlash2 Q8_0 (`n_max=7`) | ~11 s | 160.14 tok/s | 125.85 tok/s | ~22.2 GiB |
| **`Cyber-Frost-35B` IQ4_XS + DFlash2 Q8_0 (`n_max=4`)** | **~11 s** | **162.23 tok/s** | **130.34 tok/s** | **22.2 GiB** |

Live Mira two-turn tool-calling check on `Cyber-Frost-35B` (`reasoning_effort: high`, DFlash2 `n_max=4`): exact token-count match via `/apply-template` + `/tokenize` (277 / 277 on turn 1, 394 / 394 on turn 2 with 89.6% KV prefix cache hit), valid JSON tool call on turn 1 (2.06 s), and accurate final answer on turn 2 (0.83 s, 129.01 tok/s).
