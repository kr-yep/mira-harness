# Mira Harness

**English** · [繁體中文](README.zh-TW.md) · [Try Edge](https://github.com/kr-yep/mira-harness/blob/edge/docs/EDGE.md) · [MIT license](LICENSE) · [Cloud usage](#how-much-cloud-usage-it-saves)

Mira brings local models, cloud specialists and workspace tools into one chat. For example, a local model can draft meeting notes, a second provider can flag missing decisions, and you can inspect the changes before they become part of the project. The host controls file access, model grants and write permissions.

## Choose a starting point

| Goal | Start here | Requirements |
|---|---|---|
| Use chat, memory, reminders, projects and model collaboration | **`main`, the current branch** | Node.js, npm and a working model |
| Try routing and budget accounting without signing in | [Offline demo](#offline-demo) | Node.js and npm |
| Search files and aggregate tables with Rust, or assign evidence collection to a local worker | [**`edge` preview](https://github.com/kr-yep/mira-harness/tree/edge) | Also requires Rust. Exact queries need no model |

**Curious about Edge?** [Start with the Edge quickstart](https://github.com/kr-yep/mira-harness/blob/edge/README.md#start-with-two-queries-that-need-no-model) or download the [Alpha source release](https://github.com/kr-yep/mira-harness/releases/tag/edge-v0.1.0-alpha). The example finds the West row in a three-order CSV and totals East 20 and West 37 without calling a model. Only the `edge` branch supports `--edge`.

## Offline demo

Windows is the primary tested platform. These PowerShell commands require Git, Node.js 22.19 or later and npm.

```powershell
git clone --branch main https://github.com/kr-yep/mira-harness.git
cd mira-harness
npm ci --ignore-scripts
npm run demo
```

Look for `OFFLINE_SYNTHETIC_NO_NETWORK_NO_REAL_CHARGES`. The demo uses synthetic candidates and an in-memory ledger to select a route, reserve a budget and settle one request. Package installation needs network access. The demo itself runs offline and leaves the chat server stopped.

## Open your first chat

This example assumes you already run a compatible llama.cpp service. Match the endpoint, model name and context size to your server. Model weights are separate. Bind the service to loopback and block outbound traffic from the model process or container.

Run these commands from the checkout. The example creates a new profile outside the repository and permits up to ten main-model calls for one hour. For subsequent starts, reuse the profile and run the last command. Starting the server does not renew a grant.

```powershell
$profileDir = Join-Path $HOME 'mira-chat'
$until = [DateTime]::UtcNow.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ssZ')
node --experimental-strip-types scripts/init-host.mjs --directory $profileDir `
  --provider local-openai --model local-main --thinking none `
  --base-url http://127.0.0.1:18020/v1 --context-window 32768 --max-tokens 2048 `
  --max-calls 10 --expires-at $until
if ($LASTEXITCODE) { throw 'Profile creation failed' }
npm run doctor -- --config "$profileDir/host.json"
npm run web -- --config "$profileDir/host.json" --access-file "$profileDir/access.json" --port 8787
```

Open the URL printed by the server and pair locally using the code from your profile's `access.json`. Press `Ctrl+C` to stop the foreground server. The doctor command checks configuration and ledgers. Send a message to verify inference.

A new profile supports chat and text uploads. For an external compatible service, set `localMain.server.kind` to `openai-compatible` and `servedModel` to the model ID exposed by your server. To use a subscription model, run `node --experimental-strip-types scripts/init-host.mjs --help` for provider and Pi options.

## Work in one conversation

| Example | What it does |
|---|---|
| `/plan Map dependencies before editing this spec` | Review the steps and risks before changing files |
| `/discuss Compare the maintenance costs of these designs` | Collect independent answers from configured models and compare them anonymously |
| `/review Check this change for compatibility issues` | Request a cross-provider review of workspace changes |
| `/compact Keep decisions and open tasks` | Prepare a handoff summary while retaining the original conversation |

Configure workspaces, memory, reminders, image input, MCP tools and write hooks as needed. The web UI shows progress, file changes and backups. After an interruption, the host uses its local journal to determine what can resume. A request with an unknown outcome waits for reconciliation.

## Decide what can leave your machine

- **Model roles.** Configure workers, discussion seats and reviewers in `agentRoutes` using Pi (OpenAI), Claude Code or Antigravity (Gemini). Cross-provider review depends on available reviewers and your write policy.
- **Data.** A local main model can still delegate to cloud workers. Check the files and task context you authorize. Privacy mode masks configured terms and patterns such as email addresses and phone numbers. Context can still reveal identity.
- **Usage.** When quota protection is enabled, the default reserve is 20% of each subscription window. Adjust it with `quotaReservePercent`. Paid OpenRouter routes require separate authorization and a budget. Low subscription quota does not trigger a paid fallback.
- **Files.** Workspace access, host permissions, backups and review are separate controls. Keep credentials, pairing codes, conversations and profile directories outside the repository.

## How much cloud usage it saves

**Across three tasks, the Edge development build used 24,944 fewer uncached cloud tokens than standalone Codex (52.5%) and took 65.4 seconds longer.** Compared with the previous Edge build, it saved 5,131 tokens (18.5%) and finished 16.2 seconds sooner. All three scored 37/37, so the test showed no difference in final quality.

| Workflow | GPT | Gemini | Cloud total | Local 35B | Warm time |
|---|---:|---:|---:|---:|---:|
| Standalone Codex | 47,517 | 0 | 47,517 | 0 | 55.3 s |
| Previous Edge | 4,513 | 23,191 | 27,704 | 4,230 | 136.8 s |
| Edge with Rust backfill | 4,528 | 18,045 | **22,573** | 4,108 | 120.7 s |

Compared with standalone Codex, GPT usage alone fell 90.5%, but Gemini used 18,045 tokens for review. **The 52.5% saving includes Gemini.** Claude and OpenRouter each used zero tokens during the measured tasks. Cloud columns exclude reported cache reads, including 206,592 for Codex. Local totals include cache reads. Both Edge builds shared a single 173.9-second cold start, counted separately.

### Which tasks benefited?

| Uncached cloud tokens per task | Standalone Codex | Previous Edge | With Rust backfill | Change vs. previous Edge |
|---|---:|---:|---:|---:|
| Configuration and event handling | 3,448 | 7,021 | 7,830 | 809 more |
| Evidence records and archive rules | 22,319 | 6,306 | 6,909 | 603 more |
| Constrained allocation | 21,750 | 14,377 | 7,834 | **6,543 fewer** |

On allocation, Rust corrected four fields in the 35B draft before Gemini approved the result in one pass. The other two tasks together used 1,412 more cloud tokens than the previous Edge build. Standalone Codex used the fewest tokens on the configuration lookup.

This comparison predates the public port. All tasks came from one software module, with one attempt per workflow per task and different GPT models for Codex and Edge. The public Alpha ran Rust and local inference live. The cloud comparison has yet to be repeated on that release. Token counts do not directly measure subscription quota or money saved.

### Separate results for the original Harness

The original Harness got all six meeting-note runs right and used about 2,000 uncached cloud tokens per run with review. Adding a long calculation changed the outcome. Across nine runs it got seven right and used about 124,000 uncached cloud tokens, compared with 77,000 for Claude Code directly.

The original Harness and Edge studies used different tasks. Compare workflows within each study.

[Original experiments](docs/RESULTS.md) · [Edge measurements and limits](https://github.com/kr-yep/mira-harness/blob/edge/docs/RESULTS.md#edge-preview)

## Contributing

Read [AGENTS.md](AGENTS.md) first. Run `npm run typecheck` and `npm test`. For Rust changes, also run `cargo check --locked`. For prompt or inference changes, report the model, backend, expected answer and what happened in a live run. Remove secrets, paths and personal data before sharing a report.
