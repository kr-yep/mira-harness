/** Owner's temporary subscription conservation policy. local-openai is a local server, not OpenAI. */
export type DisabledProviders=['openai'];
export function validateDisabledProviders(value:unknown):DisabledProviders|undefined {
  if(value===undefined)return undefined;
  if(!Array.isArray(value)||value.length!==1||value[0]!=='openai')throw Error('invalid-disabled-providers');
  return ['openai'];
}
export function providerAllowed(disabled:DisabledProviders|undefined,provider:string):boolean {
  return !disabled||!['openai','openai-codex','azure-openai','openai-responses'].includes(provider);
}
export function agyModelAllowed(disabled:DisabledProviders|undefined,model:string):boolean {
  // Fail closed for unclassified CLI models while OpenAI is disabled.
  return !disabled||/^(gemini-|claude-)/.test(model);
}
export function routerModelAllowed(disabled:DisabledProviders|undefined,route:{modelId:string;upstream:string}):boolean {
  return !disabled||(!/^(openai|openrouter)\//i.test(route.modelId)&&!/^openai(?:\/|$)/i.test(route.upstream));
}
