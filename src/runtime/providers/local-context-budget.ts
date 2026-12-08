import type {Context} from '@earendil-works/pi-ai';
import type {LocalThinkingSelection} from './local-thinking-budget.ts';

export const LOCAL_PACKET_SERIALIZER='local-main-packet-1';
export type AdaptiveGenerationPolicy=Readonly<{mode:'adaptive';minOutputTokens:number}>;
export type LocalContextBudget=Readonly<{serializer:string;connectionProfile:string;contextWindow:number;maxTokens:number;
  templateSafetyTokens:number;targetInputTokens:number;hardInputCap:number;policy?:AdaptiveGenerationPolicy}>;
export type LocalContextCounter=Readonly<{budget:LocalContextBudget;count:(context:Context,maxTokens?:number)=>Promise<number>;
  allocate?:(inputTokens:number)=>LocalGenerationSelection&{thinking?:LocalThinkingSelection}}>;
export type LocalContextCapacity=LocalContextBudget&{state:'within-target'|'above-target'|'blocked'|'unavailable';
  inputTokens:number|null;extraInferenceCalls:0};

export function localContextBudget(contextWindow:number,maxTokens:number,connectionProfile:string,minOutputTokens?:number):LocalContextBudget{
  if(!Number.isSafeInteger(contextWindow)||!Number.isSafeInteger(maxTokens)||maxTokens<1||
    maxTokens>contextWindow||(minOutputTokens!==undefined&&(!Number.isSafeInteger(minOutputTokens)||minOutputTokens<1||minOutputTokens>maxTokens))||
    contextWindow-(minOutputTokens??maxTokens)-1024<1||!/^[a-f0-9]{64}$/.test(connectionProfile))throw Error('invalid-local-context-budget');
  const hardInputCap=contextWindow-(minOutputTokens??maxTokens)-1024;
  return Object.freeze({serializer:LOCAL_PACKET_SERIALIZER,connectionProfile,contextWindow,maxTokens,templateSafetyTokens:1024,
    targetInputTokens:Math.min(49152,Math.floor(contextWindow*0.75),hardInputCap),hardInputCap,
    ...(minOutputTokens!==undefined?{policy:Object.freeze({mode:'adaptive' as const,minOutputTokens})}:{})});
}
export function assertLocalContextBudget(value:unknown):asserts value is LocalContextBudget{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid-local-context-budget');
  const v=value as LocalContextBudget;
  if('policy' in v&&(!v.policy||typeof v.policy!=='object'||Array.isArray(v.policy)||
    Object.keys(v.policy).length!==2||v.policy.mode!=='adaptive'||typeof v.policy.minOutputTokens!=='number'))throw Error('invalid-local-context-budget');
  const expected=localContextBudget(v.contextWindow,v.maxTokens,v.connectionProfile,v.policy?.minOutputTokens);
  if(Object.keys(v).length!==Object.keys(expected).length||Object.entries(expected).some(([key,item])=>
    key==='policy'?v.policy?.minOutputTokens!==expected.policy?.minOutputTokens:(v as unknown as Record<string,unknown>)[key]!==item))throw Error('invalid-local-context-budget');
}
export type LocalGenerationSelection=Readonly<{schema:'local-generation-budget-1';inputTokens:number;minOutputTokens:number;
  maxOutputTokens:number;selectedOutputTokens:number;templateSafetyTokens:number;reason:'static'|'ceiling-available'|'context-limited'}>;
/** Host selection from the measured complete packet, not a model-authored override. */
export function localGenerationSelection(budget:LocalContextBudget,inputTokens:number):LocalGenerationSelection{
  assertLocalContextBudget(budget);
  if(!Number.isSafeInteger(inputTokens)||inputTokens<1)throw Error('invalid-input-tokens');
  if(inputTokens>budget.hardInputCap)throw Error('local-context-capacity-exceeded');
  const selectedOutputTokens=budget.policy?Math.min(budget.maxTokens,budget.contextWindow-inputTokens-budget.templateSafetyTokens):budget.maxTokens;
  return Object.freeze({schema:'local-generation-budget-1',inputTokens,minOutputTokens:budget.policy?.minOutputTokens??budget.maxTokens,
    maxOutputTokens:budget.maxTokens,selectedOutputTokens,templateSafetyTokens:budget.templateSafetyTokens,
    reason:!budget.policy?'static':selectedOutputTokens===budget.maxTokens?'ceiling-available':'context-limited'});
}
export class LocalContextCapacityError extends Error{
  readonly capacity:LocalContextCapacity;
  constructor(capacity:LocalContextCapacity){
    super(capacity.state==='blocked'?'local-context-capacity-exceeded':'local-context-counter-unavailable');
    this.capacity=capacity;
  }
}
export async function checkLocalContextCapacity(counter:LocalContextCounter,context:Context):Promise<LocalContextCapacity>{
  assertLocalContextBudget(counter.budget);
  let inputTokens:number;
  try{inputTokens=await counter.count(context);if(!Number.isSafeInteger(inputTokens)||inputTokens<1)throw Error('invalid-count');}
  catch{throw new LocalContextCapacityError({...counter.budget,state:'unavailable',inputTokens:null,extraInferenceCalls:0});}
  const capacity:LocalContextCapacity={...counter.budget,inputTokens,extraInferenceCalls:0,
    state:inputTokens>counter.budget.hardInputCap?'blocked':inputTokens>counter.budget.targetInputTokens?'above-target':'within-target'};
  if(capacity.state==='blocked')throw new LocalContextCapacityError(capacity);
  return capacity;
}
