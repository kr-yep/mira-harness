# Mira Harness

[English](README.md) · **繁體中文** · [Edge 試用指南](https://github.com/kr-yep/mira-harness/blob/edge/docs/EDGE.zh-TW.md) · [MIT 授權](LICENSE) · [省下多少雲端用量](#省下多少雲端用量)

Mira 把本機模型、雲端專家和工作區工具放進同一個對話框。你可以用本機模型整理會議紀錄，請另一家模型找出漏掉的決議，再檢查修改內容。哪些資料能讀、哪些模型能用、什麼時候能寫回，都由主機設定控制。

## 該用哪一版？

| 想做的事 | 建議入口 | 需要準備 |
|---|---|---|
| 使用原有的對話、記憶、提醒、專案和模型協作功能 | **`main`，目前這個分支** | Node.js、npm，以及一個可用的模型 |
| 先試派工和預算計算，不登入任何服務 | [下方離線示範](#離線示範) | Node.js 和 npm |
| 讓 Rust 直接查檔、算表格，或把蒐證工作交給本機模型 | [**`edge` 預覽分支](https://github.com/kr-yep/mira-harness/blob/edge/README.zh-TW.md) | 另需 Rust。精確查詢不需模型 |

**第一次想試 Edge？** [從兩道有標準答案的工作開始](https://github.com/kr-yep/mira-harness/blob/edge/README.zh-TW.md#先試兩個不需模型的查詢)，或下載 [Alpha 原始碼](https://github.com/kr-yep/mira-harness/releases/tag/edge-v0.1.0-alpha)。範例會用三筆訂單查出西區資料在哪一行，再算出東區合計 20、西區合計 37。兩個查詢都不呼叫模型。`--edge` 只在 `edge` 分支提供。

## 離線示範

以下指令使用 PowerShell。主要測試平台為 Windows，請準備 Git、Node.js 22.19 以上版本和 npm。

```powershell
git clone --branch main https://github.com/kr-yep/mira-harness.git
cd mira-harness
npm ci --ignore-scripts
npm run demo
```

看到 `OFFLINE_SYNTHETIC_NO_NETWORK_NO_REAL_CHARGES`，代表示範成功。它用模擬資料挑選模型、預留預算並結算一次請求，帳本只存在記憶體中。安裝套件需要網路，示範本身不連線，也不會啟動聊天服務。

## 開啟第一個對話

以下範例假設你已在本機啟動相容的 llama.cpp 服務。請依實際設定調整端點、模型名稱和上下文容量。Mira 不附模型權重。請限制模型只接受本機連線，並封鎖對外連線。

在剛才的專案目錄執行。範例會在專案外建立新設定，授權主模型一小時內最多呼叫十次。重啟時沿用原有設定，直接執行最後一行即可。建立設定不會自動續期。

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

開啟終端機顯示的網址，從設定目錄的 `access.json` 取得配對碼，在本機完成配對。`Ctrl+C` 可停止前景服務。`doctor` 只檢查設定和帳本。要確認模型有回應，請實際傳送一則訊息。

初始設定提供對話和文字上傳。要使用外部相容服務，可在 `localMain.server` 指定 `kind` 為 `openai-compatible`，並將 `servedModel` 設為服務實際提供的名稱。要改用訂閱模型，可查看 `node --experimental-strip-types scripts/init-host.mjs --help` 的供應商與 Pi 參數。

## 在同一個對話框工作

| 輸入範例 | 用途 |
|---|---|
| `/plan 整理這份規格，先列出相依關係` | 先看計畫和風險，再決定怎麼改 |
| `/discuss 比較這兩種實作的維護成本` | 讓已設定的模型獨立作答，再整合匿名意見 |
| `/review 檢查這次修改有沒有漏掉相容性問題` | 請其他廠商的模型複審工作區變更 |
| `/compact 保留已確認的需求和待辦` | 整理接續摘要，原對話仍保留 |

專案工作區、記憶、提醒、圖片輸入、MCP 工具和寫入後檢查需依用途設定。網頁可查看進度、檔案差異與備份。中斷時，主機會從本機紀錄判斷哪些工作可以接續。若無法確認請求是否已送達，會先停下來核對。

## 決定哪些工作可以交給雲端

- **分工**　透過 `agentRoutes` 設定 Pi（OpenAI）、Claude Code 或 Antigravity（Gemini）的工作、討論與審查角色。跨廠審查需要可用的審查模型和相應的寫回政策。
- **資料**　本機主模型仍可搭配雲端工作者。啟用前請確認允許交付的檔案與任務內容。隱私模式可遮罩指定詞彙、信箱、電話等資料，仍可能從上下文推知身分。
- **用量**　啟用訂閱額度保留後，預設每個額度週期保留 20%，可用 `quotaReservePercent` 調整。付費 OpenRouter 路線須另設授權和預算，訂閱不足不會自動轉付費。
- **檔案**　工作區讀寫範圍、主機權限、備份和審查各自生效。請把登入資料、配對碼、對話和設定目錄留在版本庫外。

## 省下多少雲端用量

**三題合計，Edge 開發版比直接使用 Codex 少用 24,944 個未快取雲端 token（52.5%），多花 65.4 秒。** 相較上一版 Edge，少用 5,131 個（18.5%），快 16.2 秒。三組都答對 37/37 欄，這次看不出品質差異。

| 作答流程 | GPT | Gemini | 雲端合計 | 本機 35B | 暖機後耗時 |
|---|---:|---:|---:|---:|---:|
| 直接使用 Codex | 47,517 | 0 | 47,517 | 0 | 55.3 秒 |
| 上一版 Edge | 4,513 | 23,191 | 27,704 | 4,230 | 136.8 秒 |
| Edge 加入 Rust 回填 | 4,528 | 18,045 | **22,573** | 4,108 | 120.7 秒 |

相較直接使用 Codex，單看 GPT 用量下降了 90.5%，但 Gemini 仍用了 18,045 個 token 做驗收。**52.5% 已計入 Gemini**。三組作答時 Claude 和 OpenRouter 都是 0。雲端欄位扣除供應商回報的快取讀取，Codex 另讀取 206,592 個快取 token。本機欄位含快取，兩版共用一次 173.9 秒的冷啟動，另計。

### 哪些工作省得最多？

| 每題未快取雲端 token | 直接使用 Codex | 上一版 Edge | 加入 Rust 回填 | 相較上一版 Edge |
|---|---:|---:|---:|---:|
| 解析設定與事件處理 | 3,448 | 7,021 | 7,830 | 多 809 |
| 核對證據紀錄與封存規則 | 22,319 | 6,306 | 6,909 | 多 603 |
| 限制條件下的配置最佳化 | 21,750 | 14,377 | 7,834 | **省 6,543** |

最佳化題中，Rust 在送審前修對了 35B 初稿的 4 個欄位，Gemini 一輪就驗收完成。另兩題則比上一版多用 1,412 個雲端 token。只做簡單設定查詢時，直接用 Codex 在這次測試中最省。

這是公開移植前的開發版比較。三題來自同一個軟體模組，每組每題各跑一次，Codex 和 Edge 使用不同的 GPT 型號。公開 Alpha 只實跑了 Rust 和本機模型，尚未重跑這組雲端比較。上述比例無法直接換算成訂閱額度或費用。

### 原版 Harness 的獨立測試

原版的兩項會議紀錄工作各測三次，本機主模型搭配審查六次都答對，平均每次約用 2,000 個未快取雲端 token。加入長篇計算後，九次任務中有七次答對，未快取雲端 token 合計約 124,000，高於直接使用 Claude Code 的 77,000。

原版與 Edge 的題組不同，兩次實驗的用量不能直接相減。

[原版測試方法和結果](docs/RESULTS.md) · [Edge 公開版實測與限制](https://github.com/kr-yep/mira-harness/blob/edge/docs/EDGE.zh-TW.md)

## 參與開發

請先讀 [AGENTS.md](AGENTS.md)，提交前執行 `npm run typecheck` 和 `npm test`。修改 Rust 時加跑 `cargo check --locked`。若更動提示詞或推理流程，請附上模型、推理引擎、預期答案和實際結果。公開回報前請移除金鑰、私人路徑和個人資料。
