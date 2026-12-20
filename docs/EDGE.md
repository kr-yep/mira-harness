# Try Mira Edge

[繁體中文](EDGE.zh-TW.md) · [Measured results](RESULTS.md#edge-preview) · [Harness overview](../README.md)

Edge is an opt-in workflow for the existing web chat. The ordinary launcher keeps the original Harness behavior. Start with a fresh profile so the inbox, journal, authorizations and evaluation history stay separate.

## Run a known-answer check

Use Node 22.19 or later, npm, stable Rust and a working native linker. This PowerShell example creates a new profile outside the checkout. It allows up to ten local main calls for one hour. Adjust the endpoint to your own loopback model. No model is needed for the two exact commands below.

```powershell
npm ci
cargo build --release --locked -p mira-edge
$profileDir = Join-Path $HOME 'mira-edge-preview'
$until = [DateTime]::UtcNow.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ssZ')
node --experimental-strip-types scripts/init-host.mjs --edge --directory $profileDir --provider local-openai --model local-main --thinking none --base-url http://127.0.0.1:18029/v1 --context-window 32768 --max-tokens 2048 --max-calls 10 --expires-at $until
if ($LASTEXITCODE) { throw 'Choose a new profile directory and check the arguments.' }
'region,units','East,12','West,37','East,8' | Set-Content -Encoding ascii (Join-Path $profileDir 'workspace/inbox/orders.csv')
npm run doctor -- --config "$profileDir/host.json"
npm run web -- --edge --config "$profileDir/host.json" --access-file "$profileDir/access.json" --port 8787
```

Open the loopback URL printed by the server. Pair privately with the code inside your profile's `access.json`. In a new chat, send each line separately.

```text
/find inbox/orders.csv West
/stats inbox/orders.csv {"columns":["units"],"groupBy":"region"}
```

Expect line 3, `West,37`, then East 20 and West 37. Search reports the matching source line. Aggregation processes the whole table. The fresh workspace allows reading supported text files in `inbox` and `documents`. Its only writable file is `documents/notes.md`. The initializer adds no cloud seats, local worker grants or paid fallback. Keep the profile, access code and logs out of Git.

## Delegate only what needs a model

- **Local main.** Normal chat uses your configured model. Run it separately. Keep Docker on an internal-only network behind a loopback proxy. Native Windows llama.cpp requires loopback binding, offline mode and an outbound firewall block. Match the profile to the served model and context length.
- **Local worker.** To opt into evidence selection, configure the host's `localWorker`, `localWorkerGrant` and `workerDataScope` as shown below. The web host checks the loopback model endpoint. Edge uses the first NVIDIA GPU's telemetry for admission. Missing telemetry or a busy GPU prevents new worker dispatch. `/gpu off` pauses Edge assignments and `/gpu auto` resumes them. Neither command unloads an externally managed service.
- **Cloud experts.** Configure your own Harness discussion routes and quota monitoring. Use `/協作 dream general` followed by a task to try adaptive routing. This command may send eligible evidence to configured experts. Use only approved material. Explicit collaboration, required independent reviews and named assignments stay blocked if the required seat is unavailable. This preview restricts paper-related collaboration to eligible GPT routes. Regular planning and summaries work with the configured main alone.
- **Feedback.** On a metered task, send `/score 95` for a quality score. The extended form is `/score quality requirements coverage interventions`. Only use `/score 100 100 100 0` after independently checking all three dimensions and confirming no intervention. Graded comparisons can change future routing. Matching tasks can reuse approved field definitions while rereading the source. Grades grant no new permissions.

For a **fresh local profile** only, the optional PowerShell snippet below authorizes a separate four-call worker on the same endpoint. Run it before the first web start if you want that worker. It grants access to task context. Do not use it with private material you have not approved for that worker.

```powershell
$path = Join-Path $profileDir 'host.json'
$cfg = Get-Content -Raw $path | ConvertFrom-Json
$cfg | Add-Member localWorker $cfg.localMain
$cfg | Add-Member workerDataScope 'official-task-context'
$cfg | Add-Member localWorkerGrant @{id='preview-worker';maxConcurrent=1;maxCalls=4;timeoutMs=120000;expiresAt=$cfg.grant.expiresAt}
[IO.File]::WriteAllText($path, ($cfg | ConvertTo-Json -Depth 12))
```

The existing Harness OpenRouter configuration stays separate. The preview does not enable automatic paid dispatch. No private profiles, weights, credentials, scores or model launch scripts are bundled.

## Check the solver without a model

From PowerShell, run this after the release build.

```powershell
'{"labels":["A","B","C"],"costs":[[8,3,6],[2,4,9]],"differentNeighbors":true,"field":1,"outputs":{"cost":2,"second":3,"gap":4,"feasible":5,"rowCosts":[6,7]},"proposal":["A","B"],"method":"optimal"}' | .\target\release\mira-edge.exe methods
```

The two jobs must use different labels. The six feasible totals are AB 12, AC 17, BA 5, BC 12, CA 8 and CB 10. The solver should choose BA, return a gap of 3 and flag the proposed AB assignment. It cannot decide whether the chosen objective captures the user's actual goal.

For the offline suite run `cargo test --locked -p mira-edge`, `npm run typecheck` and `npm test` after building the release binary. The original non-Edge entry points remain available.
