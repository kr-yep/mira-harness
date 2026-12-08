# Ablation & benchmark results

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
