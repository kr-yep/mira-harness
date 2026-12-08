export type LocalThinkingBudgetPolicy=Readonly<{mode:'qwen3.8-adaptive-v1';thinkingRatio:number;
  maxThinkingTokens:number;minVisibleTokens:number}>;
export type LocalThinkingSelection=Readonly<{schema:'local-thinking-budget-1';selectedOutputTokens:number;
  reasoningBudgetTokens:number;visibleOutputTokens:number;minVisibleTokens:number}>;

/** Explicit deployment policy, not an empirically optimal model effort setting. */
export function validateLocalThinkingBudget(policy:LocalThinkingBudgetPolicy,minOutputTokens:number):LocalThinkingBudgetPolicy{
  if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).length!==4||
    Object.keys(policy).some(key=>!['mode','thinkingRatio','maxThinkingTokens','minVisibleTokens'].includes(key))||
    policy.mode!=='qwen3.8-adaptive-v1'||!Number.isFinite(policy.thinkingRatio)||policy.thinkingRatio<=0||policy.thinkingRatio>=1||
    !Number.isSafeInteger(policy.maxThinkingTokens)||policy.maxThinkingTokens<1||policy.maxThinkingTokens>98304||
    !Number.isSafeInteger(policy.minVisibleTokens)||policy.minVisibleTokens<1||
    !Number.isSafeInteger(minOutputTokens)||minOutputTokens<=policy.minVisibleTokens||
    Math.floor(minOutputTokens*policy.thinkingRatio)<1)throw Error('invalid-local-thinking-budget');
  return Object.freeze({mode:policy.mode,thinkingRatio:policy.thinkingRatio,maxThinkingTokens:policy.maxThinkingTokens,
    minVisibleTokens:policy.minVisibleTokens});
}

/** max_tokens covers thinking plus visible output; never add thinking twice to context usage. */
export function localThinkingSelection(policy:LocalThinkingBudgetPolicy,selectedOutputTokens:number):LocalThinkingSelection{
  validateLocalThinkingBudget(policy,selectedOutputTokens);
  if(selectedOutputTokens>98304)throw Error('invalid-local-thinking-budget');
  const reasoningBudgetTokens=Math.min(Math.floor(selectedOutputTokens*policy.thinkingRatio),policy.maxThinkingTokens,
    selectedOutputTokens-policy.minVisibleTokens);
  return Object.freeze({schema:'local-thinking-budget-1',selectedOutputTokens,reasoningBudgetTokens,
    visibleOutputTokens:selectedOutputTokens-reasoningBudgetTokens,minVisibleTokens:policy.minVisibleTokens});
}
