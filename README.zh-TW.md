# Mira Harness · Edge

[English](README.md) · **繁體中文** · [Alpha 原始碼](https://github.com/kr-yep/mira-harness/releases/tag/edge-v0.1.0-alpha) · [回到原版](https://github.com/kr-yep/mira-harness/blob/main/README.zh-TW.md) · [MIT 授權](LICENSE) · [省下多少雲端用量](#省下多少雲端用量)

**一個對話框，能在本機算完的工作就留在本機。** 問「西區的訂單在哪一行」，Rust 可以直接查原始資料。要從多份紀錄找出延誤證據，35B 可以先挑選段落，Rust 再核對行號。如果還要判斷該怎麼調度，才視任務和授權交給模型規劃或複核。

Edge 是選用的預覽功能。這個分支保留原版 Harness 的對話、記憶、工作區、工具和復原機制。省略 `--edge` 會沿用一般流程。使用 [`main`](https://github.com/kr-yep/mira-harness/tree/main) 的讀者需要另取這個分支才能試用 Edge。

## 先試兩個不需模型的查詢

Windows 是主要測試平台。請準備 Git、Node.js 22.19 以上版本、npm、穩定版 Rust 和系統連結器。下面用 PowerShell 建立一份獨立設定和三筆訂單。安裝相依套件需要網路，這兩個查詢本身不需要 GPU、模型權重或雲端帳號。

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

開啟終端機顯示的本機網址，使用設定目錄中 `access.json` 的配對碼登入。將以下兩行分成兩則訊息傳送。

```text
/find inbox/orders.csv West
/stats inbox/orders.csv {"columns":["units"],"groupBy":"region"}
```

| 查詢 | 應看到的結果 | Alpha 發布時實測 |
|---|---|---:|
| 找出 West | 第 3 行，`West,37` | 27 毫秒，0 次模型呼叫 |
| 依地區加總 | East 為 12 + 8 = 20，West 為 37 | 21 毫秒，0 次模型呼叫 |

時間取自工作流紀錄，不含網頁顯示和輪詢。按 `Ctrl+C` 停止服務。再次啟動時沿用設定，只需重跑最後一行。範例給本機主模型一小時、最多十次呼叫的授權。一般聊天需要自行啟動相容服務，並核對端點及上下文容量。

## 誰負責哪一段工作？

| 角色 | 工作 | 何時需要它 |
|---|---|---|
| Harness 主機 | 管理對話、工作區、授權、用量和中斷復原 | 每次請求 |
| Rust | 搜尋、統計、求解、驗證相依欄位，依可用額度與歷史結果選路 | 可精確處理的步驟和協作派工 |
| 本機模型 | 一般對話、挑選證據、整理資料、準備交接內容 | 已啟動模型，且具備對應授權 |
| 雲端專家 | 按需規劃、實作、修正或獨立驗收 | 已配置適合的席次，且額度與資料範圍允許 |
| Dream | 比較有外部評分的工作紀錄，調整分工和複審範圍 | 有可比較的工作與評分時 |

一般對話仍有設定好的主模型。協作任務可以選一位臨時負責者，也能分階段選不同專家。沒有雲端席次時，一般規劃和摘要仍可由原主模型完成。若明確指定協作、特定模型或必要驗收，缺少相應席次就會停止。

## 從查詢進一步試派工

1. **接上本機模型。** [設定本機工作模型](docs/EDGE.zh-TW.md#什麼時候會用到模型)後，可交給它挑選資料。工作模型與主模型有各自的呼叫授權。外部服務由你管理，Docker 要使用內部網路和回環代理，原生 Windows llama.cpp 要限制回環連線、離線執行並封鎖對外連線。
2. **加入雲端專家。** 透過 `agentRoutes` 和額度監控配置 Pi（OpenAI）、Claude Code 或 Antigravity（Gemini）。設定完成後，可試 `/協作 dream general 比較 inbox/orders.csv 兩區的訂單量`。這會讓已授權的模型接觸任務資料。此預覽版將論文協作限於符合條件的 GPT 路線。
3. **回饋結果。** 完成可計量的工作後，用 `/score 95` 評分。進階格式依序為品質、需求完整度、證據涵蓋度、人工介入次數。只有逐項確認滿分且沒有介入時，才用 `/score 100 100 100 0`。符合條件的後續工作可沿用欄位定義，資料仍會重讀。

`/gpu off` 暫停 Edge 本機派工，`/gpu auto` 恢復派工。這兩個指令不會卸載外部模型。工作模型的派工檢查使用第一張 NVIDIA 顯卡的使用率，忙碌或無法讀取時會暫停新派工。

## 公開版實測

除了上面的查詢，Qwen4-35B-A3B 在兩次工作模型呼叫中找對兩條公車紀錄，分別是東區 25 輛、延誤 5 輛。批次耗時 2.282 秒，共 377 個本機 token，含 13 個快取讀取。首次冷啟動另計 146.85 秒。公開版的跨廠交接與審查使用模擬測試。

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

[公開版實測、冷啟動與重現步驟](docs/EDGE.zh-TW.md) · [三組比較與原版實驗](docs/RESULTS.md)

## 資料與權限

- 新設定可讀取 `workspace/inbox` 和 `workspace/documents` 內支援的文字檔，僅允許寫入 `documents/notes.md`。設定、配對碼、對話和評分紀錄請留在版本庫外。
- 本機主模型可以搭配雲端工作者。請確認分享範圍，隱私遮罩無法消除所有可辨識的上下文。若請求結果不明，先核對紀錄再決定下一步。
- 額度保留啟用後預設為 20%。OpenRouter 沿用 Harness 的獨立授權和預算。新設定不會自動啟用付費備援，Dream 評分也不會變更權限。

## 開發與驗證

先編譯 Rust 發行版，讓整合測試能找到執行檔。執行 `cargo test --locked -p mira-edge` 檢查 Rust 核心。派工與驗證位於 [crates/mira-edge](crates/mira-edge)，模型交接位於 [src/runtime/delegation](src/runtime/delegation)。

請先讀 [AGENTS.md](AGENTS.md)，提交前執行 `npm run typecheck` 和 `npm test`。修改 Rust 時加跑 `cargo check --locked`。若更動提示詞或推理流程，請附上模型、推理引擎、預期答案和實際結果。公開回報前請移除金鑰、私人路徑和個人資料。
