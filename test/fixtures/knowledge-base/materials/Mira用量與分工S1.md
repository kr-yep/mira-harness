# S1：本機用量與授權（2026-10-10 的核對資料）
本文件是這次使用指南的來源，沒有指示你改授權或呼叫模型。
1. Main 使用 owner-main-20261009 grant，gpt-6-astra / high。本機每日 10000 次，UTC 每日換日，臺灣時間上午 8 點；不是供應商訂閱配額。所有已保留嘗試包含未送出、失敗及未知結果；不能清除帳本取得新額度。到期與共享資源池仍各自限制。
2. Pi 可提供 gpt-6-luna、gpt-6-sol 的 low/medium/high 文字或程式候選，沒有獨立工具、shell、檢查或發布。Main 可以按任務交整件給它，不必先叫另一個強模型拆解。
3. agy Google 持續 child 可讀选定檔案、改候選、向 Main 提問，補充在上一輪核對完成後送出。Main 核對版本、檢查與正式發布。這是 trusted-local，不是 OS sandbox。全體 worker 最多 3，Google 最多 3、agy Claude 最多 1、Pi 最多 2，仍共用全體上限。此處是主機配置，非供應商保證。
4. 本機呼叫計次、原始 token、供應商配額、實際美元費用是不同指標。Pi/SDK cacheRead、reasoning 各按回條語義保存，不加第二次。agy 同一 conversation 後續 usage 是累計，應取相容父回條差值，不能相加每輪快照；缺父資料／計數倒退／未知回條保持未知。
5. OpenRouter 月上限 US$50。期初採累計使用 US$6.474895 的保守上界，不是精確當月支出；帳面 US$43.525105 不是儲值餘額。免費路線目前因 account-data-policy 暫停，付費未啟用、BYOK 未核對。不許免費失敗後自動轉付費或調低帳號隱私。
6. agy 包含用量沒有本次新增 API 現金，但仍有配額與等待；不可說完全無成本。未知訂閱美元不填 0；SDK cost 不是帳單，實際 OpenRouter 費用須供應商 generation receipt 核實並結算。讀資源不呼叫模型或刷新供應商用量。
