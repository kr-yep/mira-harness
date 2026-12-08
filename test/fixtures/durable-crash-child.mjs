import { defineExtension, hook, GenerationTask } from '@earendil-works/pi-durable';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { openFixture, context } from './durable-runtime.mjs';

const [directory, mode] = process.argv.slice(2);
setInterval(() => {}, 1000); // Keep the fixture alive until its parent forcibly terminates it.
const pause = async label => { process.send({ label }); await new Promise(() => {}); };
const extensions = mode === 'cached' ? [defineExtension({ name: 'crash-point',
  hooks: [hook(GenerationTask, { afterResponse: () => pause('response-persisted') })] })] : [];
const f = await openFixture(directory, { extensions,
  responses: mode === 'cached' ? [fauxAssistantMessage('saved before crash', { responseId: 'saved' })]
    : [() => pause('transport-entered')] });
await (await f.root.submit({ type: 'input', content: 'crash test', requestId: 'crash-message' }, context)).wait(context);
throw new Error('Fixture reached an unexpected completion');
