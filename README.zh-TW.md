# Mira Harness

**以本機為主的 agent harness。** Mira 是包在模型外面的那一層：對話迴圈、工具、記憶、跨廠商審查、額度保留與隱私過濾。主要由本機模型做事；Claude、GPT、Gemini 只在任務需要時才找來，當工作者、當另一家的審查者，或當討論的席位。

[English](README.md) · [消融與實測結果](docs/RESULTS.md) · MIT 授權

## Edge 預覽版

加上 `--edge`，就能在同一個對話框查檔案、計算 CSV 分組總和，這兩種工作都不需要呼叫模型。Rust 也能檢查支援的算式，依額度和工作性質把其餘工作交給已授權的本機或雲端模型。Dream 會比較已有評分的紀錄，判斷哪些工作適合縮小複審範圍。省略參數就沿用原本的 Harness。

這次從乾淨環境安裝，Rust 找到正確行號並算對兩區總和，**模型呼叫為零**。另一次測試由 Qwen4 35B 擔任工作模型，花 2.28 秒選對兩份資料的證據，共 377 個本機 token。這幾項都沒用到雲端。先前的三題比較與本次結果分開記錄。

**[安裝、試用與實測明細](docs/EDGE.zh-TW.md)** · [English](docs/EDGE.md)

---

## harness 幫模型做的事

| | |
|---|---|
| **本機優先** | 主模型跑在你自己的電腦上（RTX 3090 實測 Windows 原生 `llama.cpp b13171` + `ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF` `IQ3_S` 全上 40/40 層 GPU + `ngram-Q8_0` 放系統 RAM + `draft-mtp` 與 192K `q8_0` KV：64K 生成達 **172.5 tok/s**、19K 找針 **173.1 tok/s**、TS 生成 **98.8 tok/s**、兩輪工具總延遲 **1.46s**，最低剩餘顯示記憶體 `4,645 MiB`、實戰 5/5 全過；亦支援 vLLM、零外聯 Docker loopback 代理，以及 **Strata**、**LM Studio**、**Ollama** 等免金鑰 `openai-compatible` 本機回環端點）。一般聊天與本機做得來的任務，資料不會離開電腦。 |
| **跨廠商把關** | 模型要寫入的檔案，先交給**另一家**的模型審查。討論模式讓多家的最強模型各自獨立回答，主模型看的是匿名答案，誰都帶不了風向。 |
| **護欄** | 每個訂閱額度視窗都保留一部分給你（預設 20%，可調）。隱私模式在送出前把名字、信箱、電話、金鑰換成代號，回來後在本機還原。只寫工作區、不刪你的檔案、帳密不出門。 |
| **可恢復** | 每次模型呼叫都寫入 SQLite 日誌。停下來的回合會從停下的地方接著做；結果不明的請求不會盲目重送，不會重複付費。 |
| **互動與擴充** | 支援本機即時 SSE 串流與可收合思考過程、靜態前綴 Prompt Caching、網頁 `/` 快捷指令（`/discuss`、`/plan`、`/review`、`/compact`）與卡關一鍵升級、即時任務步驟清單（`update_steps`）、工作區紅綠 Diff 預覽與一鍵還原備份、`Ctrl+V` 截圖貼上與本機 `mmproj` 視覺推論，以及白名單隔離的本機 stdio MCP 客戶端與副檔名觸發的寫入驗證 Hook。 |

Mira 也是一個建在這層 harness 上的個人助理：網頁介面有對話、工作區、記憶、提醒與可選的人設。harness 讓這個助理可以放心地跑在你自己的訂閱上。

## 有沒有用？（消融實驗，小樣本）

一次拿掉一個部分，用事先寫好的標準答案評分。每種設定跑 1～3 次，結果代表方向，不是統計定論。詳見 [docs/RESULTS.md](docs/RESULTS.md)。

| 部分 | 有 | 拿掉 |
|---|---|---|
| 寫檔前跨廠商審查 | 寫錯的檔案 0 份（27 次） | 5 份（18 次） |
| 使用者要求討論 | 222 / 222 答對 | 沒討論時 529 / 555 |
| 隱私模式 | 0 筆私人資料送出 | 全部送出 |
| 提醒判斷 | 35 / 39（修兩處後 39 / 39） | 18 / 39 |
| 簡體轉繁體修正 | 0 個簡體字 | 228 個 |
| 長對話回頭查舊訊息 | 細節正確（2 / 2） | 1 次編造、1 次年份錯（2 次） |

也有誠實的負面發現：本機模型幾乎不會自己求助。討論工具開著但沒人要求時，222 題只自己開過 1 次討論，也從沒問過顧問，連它答錯的那約 5% 也一樣。

## 省下多少雲端用量

同樣三個任務各跑 3 次，雲端 token 以各家自己回報的用量計算（本機模型基準為 `Qwen3.8-27B`）。

| 任務 | Mira（本機主模型） | 直接用 Claude Code | 同一個 harness 換成雲端主模型（GPT-6.1 Sol） |
|---|---|---|---|
| 兩份會議紀錄（本機模型做得來） | **每次約 2 千**（只有一次審查） | 約 4 萬（新 6 千＋快取讀 3.4 萬） | 約 6.6 萬（新 3.4 萬＋快取讀 3.2 萬） |
| 長計算（難） | 3 次對 1 次；每次約 7.2 萬 | 3 次全對；約 6.5 萬 | 3 次全對；約 27 萬 |
| 一般聊天 | 0 | – | 全部都是雲端 |

- 本機模型做得來的工作，Mira 用的新雲端 token 比 Claude Code 直接做**少約七成**（2 千對 6.3 千），正確率一樣（6 / 6）。連有折扣的快取讀取一起算，大約少 95%（2 千對 4 萬）。
- 把難的任務算進來，**對 Claude Code 就沒有省**：9 次合計 Mira 用的新 token 反而比較多（12.4 萬對 7.7 萬）。跟同一個 harness 換成雲端主模型比，Mira 的新 token 仍然少約 73%（12.4 萬對 45.4 萬）。
- 9 次合計（含快取讀取）：Mira 22.9 萬（7 / 9 對）、Claude Code 43.8 萬（9 / 9）、雲端主模型 121 萬（9 / 9）。

## 快速開始

需要 Node.js 22.19 以上與 npm（若要建置 `crates/mira-launcher` 才需要 Rust 工具鏈）。主要在 Windows 上測試。不含模型權重。

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
```

在原始碼資料夾**外面**建立設定，指定主模型可以呼叫幾次、授權什麼時候到期：

```powershell
# 本機模型，接本機回環端點（強烈建議模型行程或容器不連外網）
# 支援 Qwen4-35B-A3B（local-main，例如 ISTA-DASLab IQ3_S + ngram-Q8_0 + draft-mtp，reasoning: low|high|xhigh|none）
# 與 Qwen3.8-27B（vLLM / llama.cpp，reasoning: medium|xhigh|none）
node --experimental-strip-types scripts/init-host.mjs --directory C:\mira-profile --provider local-openai --model local-main --thinking high `
  --base-url http://127.0.0.1:18020/v1 --context-window 196608 --max-tokens 32768 --max-calls 500 --expires-at 2027-01-01T00:00:00Z

# 或透過已安裝並登入的 Pi CLI 用雲端主模型
node --experimental-strip-types scripts/init-host.mjs --directory C:\mira-profile --provider openai-codex --model gpt-6.1-sol --thinking medium `
  --pi-cli <Pi 的 cli.js 路徑> --max-calls 200 --expires-at 2027-01-01T00:00:00Z
```

若使用 **Strata**（`Niko1221/Strata`）、**LM Studio** 或 **Ollama**（例如在 RTX 3070 等 8–16 GB 顯卡跑 Strata 專家包，或在 24 GB 卡跑 100B+ 超大模型），可改用外部 `openai-compatible` 回環端點——免 API 金鑰檔，也不依賴 `llama.cpp` 專屬的 `/apply-template` 與 `/tokenize`：

```json
// 主機設定中的 localMain 區段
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

// 服務設定中的 localModelService 區段
"localModelService": {
  "backend": "external"
}
```

然後用 `npm run host -- start --config C:\mira-profile\host.json --access-file C:\mira-profile\access.json` 開啟網頁。

雲端工作者、審查者和討論席位寫在設定的 `agentRoutes`，用的是你自己的 Claude Code、Pi（OpenAI）或 Antigravity（Gemini）登入。Mira 不會購買任何東西、不會改用付費備援，讀不到額度時會拒絕送出。保留比例用設定裡的 `quotaReservePercent` 調整。

審查和討論路線可以列同一家的兩個型號：平常用的放前面、最強的放後面。主模型平常用前者，遇到錯了代價高的請求才改用最強的。路線也可以只寫型號系列（`openai-codex/sol@latest:high`、`gemini-neon@latest-xhigh`），Mira 啟動時會自動解析成最新列出的版本。

選用：OpenRouter 的模型可以當主模型或工作者，每月有你設定的金額上限（最多 50 美元）。只在你設定的地方使用，訂閱額度不夠時也不會自動改用。付費工作者的上下文會依模型價格決定何時壓縮。

## 目錄

| 位置 | 內容 |
|---|---|
| `src/runtime/` | harness 本體：主迴圈、日誌、派工、審查、工作區、記憶、隱私、用量、本機與雲端模型連線 |
| `web/`、`scripts/`、`extensions/` | 網頁介面、主機與服務入口、Pi 上下文擴充 |
| `config/` | 主模型規則（`agent-policy.json`）與模型說明卡 |
| `crates/mira-launcher/` | 輕量級 Windows Rust 啟動器（`Mira.exe`） |
| `test/` | 用假模型的離線測試，只驗證程式邏輯，不代表模型品質 |
| `qualification/` | 真實執行工具（需要你自己的模型與外部設定檔） |

## 現況與限制

這是個人專案，目前在 Windows 與本機 RTX 3090 上每日使用。這個環境下經過完整實測，其他平台或顯卡測試較少。雲端路線依賴各家 CLI 與訂閱條款。

## 參與貢獻

歡迎回報問題、在其他環境試跑（Linux、macOS、其他顯示卡或本機模型），以及送 pull request。

- 先讀 [AGENTS.md](AGENTS.md)：裡面列出不能拿掉的保護（隱私過濾、額度保留、不寫工作區以外、帳密不離開本機、結果不明不盲目重送）與程式風格。
- 送 pull request 前請跑 `npm run typecheck`、`cargo check`（若有改動 `crates/`）與 `npm test`。改到主模型提示詞或推論協定時，也請附上實際跑模型的觀察結果。
- 問題、紀錄和測試資料裡不要放金鑰、token 或個人資料。
