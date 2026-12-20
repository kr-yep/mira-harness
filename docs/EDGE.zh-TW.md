# Mira Edge 試用指南

[English](EDGE.md) · [測試紀錄](RESULTS.md#edge-preview) · [回到首頁](../README.zh-TW.md)

Edge 在原有網頁對話框加入 Rust 工具和動態派工。一般入口仍沿用 Harness 原本的工作流。建議先建立獨立設定，讓工作檔案、對話、授權和評分與日常環境分開。

## 先試兩個有標準答案的工作

需要 Node 22.19 以上版本、npm、穩定版 Rust 和系統連結器。以下 PowerShell 指令會在專案目錄外建立新設定，授權本機主模型一小時內最多十次呼叫。請依自己的模型調整回環端點。以下兩個精確查詢不需啟動模型。

```powershell
npm ci
cargo build --release --locked -p mira-edge
$profileDir = Join-Path $HOME 'mira-edge-preview'
$until = [DateTime]::UtcNow.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ssZ')
node --experimental-strip-types scripts/init-host.mjs --edge --directory $profileDir --provider local-openai --model local-main --thinking none --base-url http://127.0.0.1:18029/v1 --context-window 32768 --max-tokens 2048 --max-calls 10 --expires-at $until
if ($LASTEXITCODE) { throw '請確認參數，並選用尚未存在的目錄。' }
'region,units','East,12','West,37','East,8' | Set-Content -Encoding ascii (Join-Path $profileDir 'workspace/inbox/orders.csv')
npm run doctor -- --config "$profileDir/host.json"
npm run web -- --edge --config "$profileDir/host.json" --access-file "$profileDir/access.json" --port 8787
```

開啟終端機顯示的本機網址，使用設定目錄中 `access.json` 的配對碼登入。在同一個新對話依序傳送以下兩行，每行一則。

```text
/find inbox/orders.csv West
/stats inbox/orders.csv {"columns":["units"],"groupBy":"region"}
```

第一題應找到第 3 行的 `West,37`。第二題讀完整張表，東區合計 20、西區合計 37。初始工作區允許讀取 `inbox` 和 `documents` 內支援的文字格式，僅允許寫入 `documents/notes.md`。不會自動建立雲端席次、本機工作模型授權或付費備援。請把設定、配對碼和紀錄留在 Git 之外。

## 什麼時候會用到模型

- **本機主模型**負責一般對話。模型服務由使用者自行管理。Docker 須使用內部網路和回環代理。Windows 原生 llama.cpp 須限制回環連線、開啟離線模式並以防火牆封鎖對外連線。
- **本機工作模型**可從多份檔案挑選證據。啟用時，網頁主機會先確認回環端點可用。Edge 利用第一張 NVIDIA 顯卡的使用率決定能否派工。顯卡忙碌或讀不到使用率時會暫停派工。`/gpu off` 暫停新派工，`/gpu auto` 恢復，外部模型仍由你管理。
- **雲端專家**需要另設 Harness 討論席次和額度監控。用 `/協作 dream general` 加上問題試用自適應派工。符合條件的證據可能交給雲端，請只使用已授權的資料。指定協作、指定人選或必要驗收缺少席次時會停止。這版將論文協作限於已授權的 GPT。一般規劃和摘要可由既有主模型完成。
- **Dream 評分**可用 `/score 95`，或依序輸入品質、需求完整度、證據涵蓋度及人工介入次數。只有獨立確認前三項都滿分且沒有介入時才用 `/score 100 100 100 0`。後續相同工作可以重用通過驗收的欄位定義，資料仍會重讀。評分不會增加任何權限。

若要讓同一台本機模型兼任工作模型，可在上述**全新本機設定**第一次啟動網頁前執行以下選用步驟。這會允許工作模型接收任務內容，另給四次呼叫額度。

```powershell
$path = Join-Path $profileDir 'host.json'
$cfg = Get-Content -Raw $path | ConvertFrom-Json
$cfg | Add-Member localWorker $cfg.localMain
$cfg | Add-Member workerDataScope 'official-task-context'
$cfg | Add-Member localWorkerGrant @{id='preview-worker';maxConcurrent=1;maxCalls=4;timeoutMs=120000;expiresAt=$cfg.grant.expiresAt}
[IO.File]::WriteAllText($path, ($cfg | ConvertTo-Json -Depth 12))
```

Harness 原有的 OpenRouter 設定仍獨立運作。Edge 入口不會自動開啟付費派工。公開版不附私人設定、權重、登入資料、既有評分或專屬模型啟動腳本。

## 公開分支實測

Rust 鎖定依賴編譯與 TypeScript 型別檢查通過。Rust 測試通過 77 項。應用程式完整測試通過 2,489 項，失敗 0 項，另有 6 項涉及 Windows 符號連結權限、程序生命週期和選用的 Python 環境，這台機器略過。

在 Windows、Node 22.23.2、Rust 發行版及獨立設定上各測一次。模型為 Qwen4-35B-A3B，置於 Docker 內部網路，經過回環代理。首次模型冷啟動另計 146.85 秒。

| 測試 | 核對結果 | 耗時 | 本機 token |
|---|---|---:|---:|
| 網頁查找 | 第 3 行 West,37 | 27 毫秒 | 0 |
| 網頁分組加總 | East 20、West 37 | 21 毫秒 | 0 |
| 網頁對話 | 只回傳指定的 ORBIT-372 | 27.035 秒 | 9,819 |
| Rust 派工挑選證據 | 配置檔第 2 行東區 25 輛，延誤檔第 1 行東區延誤 5 輛 | 2.282 秒 | 377，含快取 13 |

前三項是流程紀錄的時間，不含瀏覽器和輪詢。最後一項直接使用工作模型介面呼叫兩次，推理合計 2.259 秒。這些測試各家雲端用量均為零。跨廠規劃與驗收使用模擬測試。

第二次啟動另計 130.04 秒，使用沒有雲端席次的新設定。一般規劃由本機回答，耗時 29.756 秒、9,931 個本機 token，這項只檢查派工。自然語言摘要正確列出兩區總數，耗時 2.622 秒、3,481 個本機 token。明確指定協作卻缺少席次時，系統在 38 毫秒內停止，沒有呼叫模型或寫回。

另可在 PowerShell 檢查排程求解器。

```powershell
'{"labels":["A","B","C"],"costs":[[8,3,6],[2,4,9]],"differentNeighbors":true,"field":1,"outputs":{"cost":2,"second":3,"gap":4,"feasible":5,"rowCosts":[6,7]},"proposal":["A","B"],"method":"optimal"}' | .\target\release\mira-edge.exe methods
```

兩項工作必須分配不同選項。手算六個可行成本為 AB 12、AC 17、BA 5、BC 12、CA 8、CB 10。實跑結果選 BA，次佳 CA，差額 3。Rust 能核對這組限制下的最小成本，目標和限制是否恰當仍須判斷。

## 先前開發版的三題比較

[完整分項](RESULTS.md#earlier-controlled-comparison)包括同一個軟體模組的設定、證據紀錄和配置最佳化，每組各跑一次。三組嚴格評分均為 37/37。加入 Rust 回填後，雲端新 token 合計 22,573，相較單獨使用 Codex 的 47,517 少 52.5%，代價是多花 65.413 秒。相對上一版 Edge 省 18.5%，節省集中在最佳化題，另外兩題用量上升。這次公開移植沒有重跑該組雲端比較。樣本不足以推論一般專案的平均收益或訂閱費用。

離線驗證請先編譯發行版，再執行 `cargo test --locked -p mira-edge`、`npm run typecheck` 和 `npm test`。
