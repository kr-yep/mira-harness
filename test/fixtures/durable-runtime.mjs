import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Type } from 'typebox';
import { BudgetLedger } from '../../src/usage/budget.mjs';
import { WorkAuthority } from '../../src/runtime/main/work-authority.ts';
import { admissionRegistry } from '../../src/runtime/usage/durable-admission.ts';

export const context = BACKGROUND_CONTEXT;
export const guardProbe = defineExtension({name:'guard-probe',tools:[defineTool({name:'guard_probe',description:'Report that the probe executed.',
  parameters:Type.Object({}),replay:'safe',executionMode:'sequential',execute:()=>({output:[{type:'text',text:'executed'}]})})]});
export async function openFixture(directory, options = {}) {
  const ledger = new BudgetLedger(join(directory, 'budget.sqlite'), { limitMicros: options.limitMicros ?? 100 });
  ledger.openPeriod('2026-10', { openingSpentMicros: 0 });
  ledger.openTask('work', { limitMicros: 100 });
  const authority = new WorkAuthority(join(directory, 'work.sqlite'));
  const work = authority.create('work');
  const faux = fauxProvider({ api: options.api ?? 'mira-test-faux', tokensPerSecond: 0 });
  faux.setResponses(options.responses ?? [fauxAssistantMessage('candidate', { responseId: 'synthetic-result' })]);
  const models = createModels(); models.setProvider(faux.provider);
  const route = options.routeFactory?.({ authority, ledger });
  if (route) models.setProvider(route.provider);
  const source = createRegistry();
  for (const extension of [...options.extensions ?? [], ...options.extensionsFactory?.(authority) ?? []]) source.install(extension);
  const policy = { runtimeId: 'fixture', authority, ledger, period: () => '2026-10', quote: () => 60,
    receipt: message => ({ actualCostMicros: 10, evidence: `synthetic:${message.responseId ?? 'receipt'}` }),
    ...(route ? { quote: route.quote, dispatch: route.dispatch, receipt: route.receipt } : {}),
    ...options.policy };
  const reports = [];
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'durable.sqlite')),
    { models, registry: admissionRegistry(source, policy), settings: {
      retry: { enabled: false }, compaction: { enabled: false }, ...options.settings },
      onReport: report => reports.push(report.error) }, context);
  const root = await harness.root(context, { agent: { model: route ? { provider: route.model.provider, modelId: route.model.id } : { provider: 'faux', modelId: 'faux-1' }, thinkingLevel: 'off' } });
  // Reopen must not silently rebind cancelled/superseded work.
  if (work.revision === 1 && work.state === 'active') authority.bind(`fixture:${root.id}`, { workId: 'work', revision: 1 });
  return { harness, root, ledger, authority, faux, reports, policy, route,
    async close() { await harness.close(context); authority.close(); ledger.close(); } };
}
