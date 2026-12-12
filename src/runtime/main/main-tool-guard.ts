import type {Message} from '@earendil-works/pi-ai';
import type {Context} from '@earendil-works/chord/context';
import {defineExtension,hook,ToolTask} from '@earendil-works/pi-durable';
import {digest} from './main-journal.ts';

const collectionTools=new Set(['collect_agent','collect_document','collect_local']);
const loopError='loop-guard: repeated identical tool call; change strategy, delegate via start_agent, or summarize what you found';
const limitError='turn-tool-limit: active turn reached tool limit; summarize findings, checkpoint_work, or reply to the owner';

export function mainToolGuard(local:boolean,readMessages:(context:Context)=>Promise<readonly Message[]>){
  return defineExtension({name:'mira-main-tool-guard',hooks:[hook(ToolTask,{async beforeTool(call,_api,context){
    if(call.parent||collectionTools.has(call.name))return;
    const messages=await readMessages(context);
    const assistant=messages.findLast(m=>m.role==='assistant');
    const current=assistant?.content.find(b=>b.type==='toolCall'&&b.id===call.id);
    if(current?.type!=='toolCall')return;
    // Durable commits the assistant entry before starting its tool tasks. Use the original
    // arguments and transcript order, including earlier siblings in a parallel round.
    const args=digest(current.arguments);
    let repeats=0,steps=0;
    for(let i=messages.findLastIndex(m=>m.role==='user')+1;i<messages.length;i++){
      const message=messages[i]!;
      if(message.role!=='assistant')continue;
      for(const block of message.content){
        if(block.type!=='toolCall'||collectionTools.has(block.name))continue;
        if(block===current){
          if(repeats>=2)return {block:loopError};
          if(local&&steps>=40)return {block:limitError};
          return;
        }
        steps++;
        if(block.name===call.name&&digest(block.arguments)===args)repeats++;
      }
    }
  }})]});
}
