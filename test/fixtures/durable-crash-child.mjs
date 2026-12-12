import { defineExtension, hook, GenerationTask, ToolTask } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { mainToolGuard } from '../../src/runtime/main/main-tool-guard.ts';
import { openFixture, context, guardProbe } from './durable-runtime.mjs';

const [directory, mode] = process.argv.slice(2);
setInterval(() => {}, 1000); // Keep the fixture alive until its parent forcibly terminates it.
const pause = async label => { process.send({ label }); await new Promise(() => {}); };
const extensions = mode === 'cached' ? [defineExtension({ name: 'crash-point',
  hooks: [hook(GenerationTask, { afterResponse: () => pause('response-persisted') })] })] : [];
let f;
if(mode==='tool-guard')extensions.push(guardProbe,mainToolGuard(false,async ctx=>(await f.root.context(ctx)).messages),
  defineExtension({name:'crash-before-tool-error-commit',hooks:[hook(ToolTask,{afterTool(call,result){
    if(call.id==='repeat-3')return pause(JSON.stringify(result).includes('loop-guard:')?'guard-blocked':'guard-missed');
  }})]}));
const responses=mode==='cached'?[fauxAssistantMessage('saved before crash',{responseId:'saved'})]:mode==='tool-guard'?
  [fauxAssistantMessage([1,2,3].map(i=>fauxToolCall('guard_probe',{}, {id:`repeat-${i}`})),{stopReason:'toolUse'})]:
  [()=>pause('transport-entered')];
f=await openFixture(directory,{extensions,responses});
await (await f.root.submit({ type: 'input', content: 'crash test', requestId: 'crash-message' }, context)).wait(context);
throw new Error('Fixture reached an unexpected completion');
