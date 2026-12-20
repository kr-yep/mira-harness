# Mira Harness · Edge

**English** · [繁體中文](README.zh-TW.md) · [Alpha source release](https://github.com/kr-yep/mira-harness/releases/tag/edge-v0.1.0-alpha) · [Original Harness](https://github.com/kr-yep/mira-harness/tree/main) · [MIT license](LICENSE)

**One chat, with exact work handled locally.** Ask where the West order appears and Rust can return the source line. To find evidence of delays across several reports, a local worker can select passages for Rust to check. If you also need a new dispatch plan, Edge can bring in authorized models to plan or review it.

Edge is an opt-in preview. This branch retains Harness chat, memory, workspaces, tools and recovery. Omit `--edge` to use the regular workflow. If you have [`main`](https://github.com/kr-yep/mira-harness/tree/main) checked out, get this branch separately to try Edge.

## Start with two queries that need no model

Windows is the primary tested platform. Install Git, Node.js 22.19 or later, npm, stable Rust and a native linker. These PowerShell commands create an isolated profile and a three-order dataset. Dependency installation needs network access. The two queries need no GPU, model weights or cloud account.

```powershell
git clone --branch edge https://github.com/kr-yep/mira-harness.git mira-edge-preview
cd mira-edge-preview
npm ci
cargo build --release --locked -p mira-edge
if ($LASTEXITCODE) { throw 'Rust build failed' }

$profileDir = Join-Path $HOME 'mira-edge-profile'
$until = [DateTime]::UtcNow.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ssZ')
node --experimental-strip-types scripts/init-host.mjs --edge --directory $profileDir `
  --provider local-openai --model local-main --thinking none `
  --base-url http://127.0.0.1:18029/v1 --context-window 32768 --max-tokens 2048 `
  --max-calls 10 --expires-at $until
if ($LASTEXITCODE) { throw 'Profile creation failed' }

'region,units','East,12','West,37','East,8' | Set-Content -Encoding ascii (Join-Path $profileDir 'workspace/inbox/orders.csv')
npm run doctor -- --config "$profileDir/host.json"
npm run web -- --edge --config "$profileDir/host.json" --access-file "$profileDir/access.json" --port 8787
```

Open the local URL printed by the server. Pair using the code in your profile's `access.json`. Send the following lines as two separate chat messages.

```text
/find inbox/orders.csv West
/stats inbox/orders.csv {"columns":["units"],"groupBy":"region"}
```

| Query | Expected result | Alpha release check |
|---|---|---:|
| Find West | Line 3, `West,37` | 27 ms, 0 model calls |
| Sum by region | East 12 + 8 = 20, West 37 | 21 ms, 0 model calls |

Times come from the workflow journal and exclude browser and polling latency. Press `Ctrl+C` to stop the server. Reuse the profile by running just the last command. The example permits ten local main calls for one hour. For ordinary chat, start a compatible model service and match the endpoint and context size to your server.

## How the work is divided

| Component | Role | When it runs |
|---|---|---|
| Harness host | Owns conversation state, workspace access, grants, usage and recovery | Every request |
| Rust | Searches, aggregates, solves supported constraints, checks dependent fields and selects routes using quota and past results | Exact operations and orchestration |
| Local model | Handles chat, selects evidence, organizes data and prepares handoffs | When a model is available and authorized for the role |
| Cloud specialists | Plan, implement, repair or independently review work | When the required seats, quota and data permissions are available |
| Dream | Compares externally graded runs to refine routing and review scope | When comparable outcomes are available |

Ordinary chat still has a configured main model. A collaborative task can use a temporary lead or choose different specialists for each stage. Without cloud seats, ordinary planning and summaries stay with the configured main. Explicit collaboration, named assignments and mandatory reviews stop when a required seat is missing.

## Add capabilities one at a time

1. **Connect a local worker.** Follow the [worker setup](docs/EDGE.md#delegate-only-what-needs-a-model) to enable evidence selection. The worker and main have separate call grants. Manage the model service externally. Use an internal Docker network behind a loopback proxy, or run Windows llama.cpp offline with loopback binding and outbound traffic blocked.
2. **Configure cloud specialists.** Set up discussion seats in `agentRoutes` and quota monitoring for Pi (OpenAI), Claude Code or Antigravity (Gemini). Then try `/協作 dream general Compare regional totals in inbox/orders.csv`. Authorized experts may receive task evidence. The current preview limits paper-related collaboration to eligible GPT routes.
3. **Grade the result.** Use `/score 95` after a metered task. The extended form records quality, requirements, evidence coverage and manual interventions, in that order. Use `/score 100 100 100 0` only after independently confirming full marks and no interventions. Matching tasks can reuse approved field definitions while rereading the data.

`/gpu off` pauses Edge assignments and `/gpu auto` resumes them. Neither unloads an external service. Worker admission checks the first NVIDIA GPU and declines new assignments when the device is busy or telemetry is unavailable.

## What we measured

**Public preview.** In addition to the queries above, Qwen4-35B-A3B selected both expected bus records in two worker calls, identifying 25 buses in the East and 5 delayed. The batch took 2.282 seconds and 377 local tokens, including 13 cache reads. The first cold start took 146.85 seconds separately. Cloud handoffs and review were tested with simulated providers.

**Earlier development build.** All three workflows scored 37/37 on three structured tasks. Edge with Rust backfill used 52.5% fewer uncached cloud tokens than standalone Codex and took 65.4 seconds longer. Compared with the preceding Edge build, it used 18.5% fewer uncached cloud tokens. The allocation problem accounted for all the savings. Usage rose on the other two tasks. This sample cannot predict subscription savings.

[Reproduce the public checks](docs/EDGE.md) · [Full comparison and original experiments](docs/RESULTS.md)

## Data and permissions

- The example profile reads supported text files under `workspace/inbox` and `workspace/documents`. Its only writable workspace file is `documents/notes.md`. Keep profiles, pairing codes, conversations and grades outside Git.
- A local main model can still have cloud workers. Check what you authorize for sharing. Masking cannot remove all identifying context. An uncertain request outcome waits for reconciliation.
- Quota protection reserves 20% by default when enabled. OpenRouter uses separate Harness authorization and budget controls. New profiles do not enable paid fallback. Dream grades cannot change permissions.

## Development and verification

Build the release binary first so integration tests can find it. Run `cargo test --locked -p mira-edge` for the Rust core. See [crates/mira-edge](crates/mira-edge) for routing and verification, and [src/runtime/delegation](src/runtime/delegation) for model handoffs.

Read [AGENTS.md](AGENTS.md) first. Run `npm run typecheck` and `npm test`. For Rust changes, also run `cargo check --locked`. For prompt or inference changes, report the model, backend, expected answer and what happened in a live run. Remove secrets, paths and personal data before sharing a report.
