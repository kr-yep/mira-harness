# Mira 驗證入口

這裡放驗證 Mira 的工具，不是日用功能。`src/`、`scripts/`、`extensions/`、`web/` 不得載入這裡、`test/`、`examples/` 或 `experiments/` 的程式；離線依賴檢查位於 `test/qualification-boundary.test.mjs`，同時檢查 import、直接子程序路徑與內嵌 Node 測試命令；不能只靠檔案放在不同資料夾。計算出的動態 import 另外列出，仍須審查其實際目的地。

- `lib/`：對話證據驗證、合成試跑與 qualification 輔助程式。`cost-convergence-offline.mjs` 是現行零網路／零真實推論的合成矩陣；從凍結 experiment 保留的原內容採用，僅更新來源 imports，npm 測試使用此處，不再直接載入舊實驗入口。
- `fixtures/`：固定情境、scripted provider、repo 驗收容器來源。
- `native/`：Windows 合成隔離探針，沒有正式模型工具接線。
- `config/`：探針歷史設定／授權原文，保留 bytes；不是本輪有效執行授權。
- `python/`：固定 Docling 快取的檔案發現、完整性與邊界驗證，不由轉檔流程載入。
- `powershell/`：歷史 Windows 原生 runner 資產驗證。原生 Qwen start 已停用，正式腳本只保留舊程序的 status／stop；新啟動須依 DEV 的斷網隔離規範。
- `cli/`：人工驗證入口。`verify-main-conversation.mjs`、`qualify-main.mjs`、`codex-trial-preflight.mjs`、`pi-smoke.sh` 為離線檢查；Windows 探針會建立本機程序／暫存隔離資源；`public-trial.mjs`、`durable-free-smoke.mjs`、`mira-live-check.mjs` 會呼叫真實服務，不能當普通離線測試執行。舊授權與檔案搬移都不授權新實跑。

`npm` 既有驗證命令已指向新路徑。舊 `mira service prepare/activate` 改由 `node qualification/cli/mira-trial-setup.mjs prepare`／`activate "owner approval text"` 明示操作；同一固定有限方案、同一原帳本，不重置或延長既有 grant。

本地模型 HTTP 契約可獨立執行 `npm run test:local-transport`，沿用 `test/local-main-connection.test.mjs` 的 loopback 假伺服器；不使用 GPU、模型、供應商登入或外部網路。涵蓋正常回覆、HTTP 錯誤、逾時／取消、損壞 JSON、空白答案與實際模型身分，也驗證無重試／備援、工具呼叫與 length 截斷。逾時測試包含受控短計時與 socket 中止，並非全程虛擬時鐘；伺服器與連線由測試清理。這是 transport qualification，不是模型品質或文件交付驗收。

```powershell
$env:MIRA_TEST_DEV_ROOT = 'C:/path/to/dev-workspace'
node qualification/cli/qualify-main.mjs --out C:/path/outside/repository
```

每次明示驗證產生獨立 `attempt-*` 回條、輸入雜湊與完整 log，不覆蓋舊失敗。身分包含第一方程式、設定、測試及輔助檔、Node 執行檔／版本、OS 身分及環境值雜湊；另核對實際 `node_modules`、PDF venv、基礎 Python、轉檔器與 lock，以及該套 Windows runner 測試使用的 request／cache 資產。資格程式完整讀取安裝內容，不以套件名稱或 lockfile 代替實際 bytes，也不由正式 runtime 反覆執行。

schema 3 回條只有外部範圍完整、前後身分相同、檢查通過且沒有 skipped 項目時才標示 `cacheEligible`。這是後續重用的必要條件；本命令仍執行明示的獨立 attempt，不自動重送舊模型工作。缺少環境、連結指向未涵蓋來源或舊 schema 回條不能當完整資格；外部檔案新增、移除或內容變更會改變身分。OS 身分不是整個作業系統磁碟快照；範圍限本離線套件，不等於真模型、PDF 正式交付或已部署主機驗收。

使用者任務的成果檢查、授權與來源撤銷、未知用量阻擋、主機租約與安全寫回屬正式行為，仍在 runtime。`scripts/check-local-workspace.mjs` 只檢查使用者文件副本的 UTF-8／JSON 格式。原先混入的 Mira 自我回歸／型別檢查已拆至 `qualification/cli/check-mira-candidate.mjs`，由開發者在驗收副本明示執行，日用入口不轉呼叫它；`scripts/trial-audit.mjs` 是未知費用的帳務核對入口。不能為了目錄分離移除這些功能。

文件主機在啟動時核對已准入的 runtime、工具鏈與快取身分，各專案與工作共用該次 admission。新操作記錄 `environment-startup.json`，不是執行後重新雜湊的證明；舊操作仍依原 `toolchain-after.json`／`runtime-after.json` 契約讀取。執行期間變更固定環境須關閉主機、重新驗證與啟動；不支援熱替換。來源、當次權限、停止證據與輸出內容仍逐操作檢查。

`experiments/` 保留凍結實驗與舊啟動器，不是現行操作入口；其中舊 grant 自動建立、agy Claude 與未隔離 Qwen 路線不符合現在規範，不能直接重跑。這輪只讀程式、保留原 bytes，未重新驗收歷史結果。

Rust `crates/mira-core` 是未採用且執行路徑已停用的原型，詳見 [原型邊界](../crates/mira-core/README.md)。模型、工具、子程序與 supervisor 入口均拒絕執行，固定展示不繞過關卡；帳務、隔離及完成判定缺口保留，不計入正式產品驗收。新增 Rust 隔離測試尚未編譯／執行，本機無 Cargo。

11/16 owner 再次確認驗證與實際運作必須分開。這次發現舊規則雖已存在，但只掃 import 的測試漏掉了內嵌子程序測試命令；修補的是程式與既有防線，不另增一套規則。原失敗、動態載入查核與修正後結果見[本輪分離證據](../../mira-token-diet-20261028/daily-acceptance-20261116/report.md)。
