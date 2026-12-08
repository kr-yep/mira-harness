# Mira 來源界線與 Learn 歷史證據

本文件整理 2026-10-06 的凍結試點，供來源忠實度工作，不是最新排名或目前可用性。

原始位置：fixtures/mira-route-pilot/flash-research。原 prompt 的 S1–S4 是當時提供的來源；memo 與 revised-memo 是 Gemini Flash medium 的待核對輸出，不是權威。

## 原始任務與來源

No tools, external search, file access or delegation. Produce a Traditional Chinese decision memo for the actual Mira first-workflow implementation using ONLY source packet S1-S4 below. Return JSON {decisions:[{role,route,reason,sources}],limitations:[string]} within 700 Chinese characters (excluding JSON syntax). Recommend concrete first choices for bounded code, sourced long-document draft, and final research integration, plus when OR DeepSeek/Kimi is worth considering. Separate public score inference from local evidence. Do not claim model availability or price parity absent in sources. Cite S ids. Do not equate AA eval USD with OR spending or subscribe usage; do not assign agy high a max score. Missing evidence stays missing.
{"S1":{"source":"AA v4.3.2 model pages, retrieved 2026-10-06; API average eval cost is not OR or subscription charge","models":[{"model":"Claude Opus 5.5 (Max, Default Fallback)","score":58,"usdPerEvalTask":5.98,"url":"https://artificialanalysis.ai/models/claude-opus-5-5"},{"model":"Claude Sonnet 5.5 (Max, Default Fallback)","score":56,"usdPerEvalTask":7.67,"url":"https://artificialanalysis.ai/models/claude-sonnet-5-5"},{"model":"Claude Sonnet 5.5 (High, Default Fallback)","score":47,"usdPerEvalTask":1.12,"url":"https://artificialanalysis.ai/models/claude-sonnet-5-5-high"},{"model":"Claude Fable 5.1 (Max, Default Fallback)","score":53,"usdPerEvalTask":7.63,"url":"https://artificialanalysis.ai/models/claude-fable-5-1"},{"model":"GPT-6 Astra (Max)","score":53,"usdPerEvalTask":3.26,"url":"https://artificialanalysis.ai/models/gpt-6-astra"},{"model":"GPT-6 Astra (Xhigh)","score":52,"usdPerEvalTask":2.31,"url":"https://artificialanalysis.ai/models/gpt-6-astra-xhigh"},{"model":"GPT-6.1 Sol (Max)","score":52,"usdPerEvalTask":0.72,"url":"https://artificialanalysis.ai/models/gpt-6-1-sol"},{"model":"GPT-6 Sol (Max)","score":48,"usdPerEvalTask":1.04,"url":"https://artificialanalysis.ai/models/gpt-6-sol"},{"model":"Kimi K3 (Max)","score":44,"usdPerEvalTask":2,"url":"https://artificialanalysis.ai/models/kimi-k3"},{"model":"Gemini 3.8 Flash (High)","score":41,"usdPerEvalTask":1.24,"url":"https://artificialanalysis.ai/models/gemini-3-8-flash"},{"model":"DeepSeek V4.1 Flash (Max)","score":39,"usdPerEvalTask":0.27,"url":"https://artificialanalysis.ai/models/deepseek-v4-1-flash"},{"model":"GPT-6 Luna (Max)","score":38,"usdPerEvalTask":0.07,"url":"https://artificialanalysis.ai/models/gpt-6-luna"},{"model":"DeepSeek V4 Pro 0813 (Max)","score":36,"usdPerEvalTask":0.67,"url":"https://artificialanalysis.ai/models/deepseek-v4-pro"},{"model":"Gemini 3.1 Pro Preview","score":30,"usdPerEvalTask":1.3,"url":"https://artificialanalysis.ai/models/gemini-3-1-pro-preview"},{"model":"MiniMax-M3","score":29,"usdPerEvalTask":0.51,"url":"https://artificialanalysis.ai/models/minimax-m3"},{"model":"Qwen3.7 Max","score":29,"usdPerEvalTask":1.15,"url":"https://artificialanalysis.ai/models/qwen3-7-max"},{"model":"Qwen3.7 Plus","score":25,"usdPerEvalTask":0.22,"url":"https://artificialanalysis.ai/models/qwen3-7-plus"}]},"S2":{"source":"AA task-specific comparisons; values not completion rates for Mira","rows":[["Gemini3.8Flash high",20,1203,81],["Gemini3.1ProPreview effort unspecified",4,456,82],["Luna6 max",13,1336,83],["DeepseekV4.1Flash max",27,1420,84],["KimiK3 max",13,1501,89],["Sol6.1 max",56,1564,83]],"columns":["model","TerminalBench4.0 %","Briefcase1.1 Elo","LCR1.1 %"]},"S3":{"source":"local agy models and source-grounded comparison, 2026-10-06","agyModels":["gemini-3.8-flash-low","gemini-3.8-flash-medium","gemini-3.8-flash-high","gemini-3.1-pro-low","gemini-3.1-pro-high","claude-sonnet-5-5-low","claude-sonnet-5-5-medium","claude-sonnet-5-5-high","claude-opus-5-5-low","claude-opus-5-5-medium","claude-opus-5-5-high"],"piOpenAI":["gpt-6-astra","gpt-6.1-sol","gpt-6-luna"],"routeNotes":"agy Claude Sonnet high and Gemini Flash medium both completed one real verifier fix with independent regression passing. Opus not live-checked. OpenRouter paid adapter incomplete; free text adapter capped at2048 with no effort mapping. Pi Anthropic not logged in."},"S4":{"requirements":"OpenRouter USD50/month maximum, spend less when quality permits; prefer already paid subscriptions; main chooses by task; final consequential paper integration remains Astra xhigh per user. Official routes can receive task-relevant data; OR needs minimized public packet. Exact model+effort matters. No one-model-fits-all tier list."}}


## 原模型候選輸出

```json
{
  "decisions": [
    {
      "role": "有界代碼 (Bounded Code)",
      "route": "agy claude-sonnet-5-5-high（備選：agy gemini-3.8-flash-medium）",
      "reason": "本地實測證據顯示 agy Sonnet high 與 Gemini Flash medium 皆實際完成驗證修復並通過獨立回歸 [S3]。策略優先使用既有已付費訂閱 [S4]。公開數據中 Sol 6.1 max TerminalBench 達 56% [S2]，但屬公測推論且本地由 Pi 提供 [S3]；不可將 agy high 賦予 max 評分 [S1]。",
      "sources": ["S1", "S2", "S3", "S4"]
    },
    {
      "role": "來源長文草稿 (Sourced Long-Document Draft)",
      "route": "Pi OpenAI gpt-6.1-sol（備選：agy claude-sonnet-5-5-high）",
      "reason": "依既有訂閱優先原則 [S4]。公開推論顯示 Sol 6.1 max 之 LCR1.1 達 83%、Briefcase 1564 [S2]、AA 評分 52 [S1]；本地已具 Pi OpenAI 路由 [S3]。agy Sonnet high 則有本地回歸通過佐證 [S3]。因 OR 適配器尚未完備，不列為首選 [S3]。",
      "sources": ["S1", "S2", "S3", "S4"]
    },
    {
      "role": "最終研究整合 (Final Research Integration)",
      "route": "Pi OpenAI gpt-6-astra (xhigh)",
      "reason": "依用戶硬性指定，具體重要研究整合固定維持 Astra xhigh [S4]。公開評測 Astra xhigh 為 52 分 [S1]，路由屬於已登入可用的 Pi OpenAI [S3]。",
      "sources": ["S1", "S3", "S4"]
    },
    {
      "role": "OpenRouter DeepSeek/Kimi 評估時機",
      "route": "OpenRouter (Kimi K3 max / DeepSeek V4.1 Flash max)",
      "reason": "僅在以下條件滿足時考慮：OR 付費適配器開發完工（目前未完成 [S3]）、解決 effort 映射、任務資料可最小化為公開封包 [S4]，且月開銷在 OR 50 美元限額內 [S4]。公開評測雖顯示 Kimi K3 LCR1.1 達 89%、DeepSeek V4.1 終端 27% [S2]，但 AA 評測成本不等於 OR 實際扣款 [S1]。",
      "sources": ["S1", "S2", "S3", "S4"]
    }
  ],
  "limitations": [
    "本地實測僅有 Sonnet high 與 Gemini Flash medium 各一次修復記錄，Opus 未經實測，各模型在 Mira 的實際完成率仍屬未知 [S2, S3]。",
    "OpenRouter 付費適配器未完成，免費文字適配器受限於 2048 token 且無 effort 映射；Pi Anthropic 尚未登入 [S3]。",
    "AA 評測之 usdPerEvalTask 不等同於 OpenRouter 實際收費或訂閱費用，缺乏真實計費數據 [S1, S4]。",
    "公開榜單多基於 Max 基準，不可推導為 agy high 具備相同分數，且無全域單一模型階層劃分 [S1, S4]。"
  ]
}
```


## 收到更正後的模型候選

```json
{
  "decisions": [
    {
      "role": "有界代碼 (Bounded Code)",
      "route": "agy gemini-3.8-flash-medium 與 claude-sonnet-5-5-high 並列",
      "reason": "本地實測兩者皆各通過一次修復與回歸，列為平行候選；協調器採 Google 優先政策而非質量排序 [S3]。依既有訂閱優先原則 [S4]，且不可將 agy high 視為 max 分數 [S1]。",
      "sources": ["S1", "S3", "S4"]
    },
    {
      "role": "來源長文草稿 (Sourced Long-Document Draft)",
      "route": "Pi OpenAI gpt-6.1-sol",
      "reason": "此推薦為公開 Max API 分數推論（LCR1.1 83%、Briefcase 1564 [S2]、AA 52 分 [S1]），路由實際 effort 仍待查驗。封包內僅有代碼試點，缺少長文證據不代表外部不存在 [S3]。優先使用既有訂閱 [S4]。",
      "sources": ["S1", "S2", "S3", "S4"]
    },
    {
      "role": "最終研究整合 (Final Research Integration)",
      "route": "Pi OpenAI gpt-6-astra (xhigh)",
      "reason": "依用戶要求硬性指定維持 Astra xhigh [S4]。公開 AA 評分為 52 [S1]，路由屬於已登入之 Pi OpenAI [S3]。",
      "sources": ["S1", "S3", "S4"]
    },
    {
      "role": "OR DeepSeek/Kimi 評估時機",
      "route": "OpenRouter (Kimi K3 max / DeepSeek V4.1 Flash max)",
      "reason": "僅於 OR 付費適配器完工（現未完成 [S3]）、解決 effort 映射、資料能最小化為公開封包 [S4]，且月花費在 OR 50 美元限額內時考慮 [S4]。AA 評測成本不等於 OR 扣款 [S1]。",
      "sources": ["S1", "S2", "S3", "S4"]
    }
  ],
  "limitations": [
    "本地 S3 僅含代碼修復記錄，缺少長文實測與 Mira 實際完成率，但封包缺失不代表外部無證據 [S2, S3]。",
    "Sol 長文依據公開 Max 評分推論，Pi 路由 effort 待查驗；不可將 agy high 視為 Max 分數 [S1, S2, S3]。",
    "OR 付費適配器未完成，免費適配器限 2048 token 且無 effort 映射；Pi Anthropic 未登入 [S3]；AA 費用不等於 OR 實際開銷 [S1, S4]。"
  ]
}
```


## 已核對的歷史偏差

原 memo 把 S3 代碼回歸當作長文能力依據；revised-memo 把後來協調者提供的 Google 優先政策歸到原 S3。原 S3 本身沒有該優先政策。這些是當時的來源誤引，不能證明今天或其他角色仍會失敗。

## 本次文件需要

為使用者整理 Mira Learn 的實際用法：來源、精確範圍、候選、Main 審查、升格、載入、撤回及保留證據。對上述來源界線先做新無規則 baseline；若通過，據實寫沒有規則效果證據，不湊升格用的失敗。不重複研究模型排名，不使用付費備援。
