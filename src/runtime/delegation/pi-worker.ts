import { getSupportedThinkingLevels, type Models, type ModelThinkingLevel } from '@earendil-works/pi-ai';

/** Main's own OpenAI model list (scripts/main.mjs). Discovery is local only; catalog presence is not evidence of account availability. */
export function piWorkerModels(models:Models):Record<string,ModelThinkingLevel[]> {
  // Pi's simple Codex adapter omits reasoning when off, which can select a server default.
  // Do not advertise off as a faithfully selectable effort on this route.
  return Object.fromEntries(models.getModels('openai-codex').map(model=>[model.id,getSupportedThinkingLevels(model).filter(e=>e!=='off')]));
}
