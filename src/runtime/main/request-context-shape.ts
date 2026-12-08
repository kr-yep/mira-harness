import {createHash} from 'node:crypto';
import type {Context} from '@earendil-works/pi-ai';
import {getCurrentTools} from '@earendil-works/pi-ai/utils/transcript';

const encoded=(value:unknown)=>JSON.stringify(value)??'null';
const bytes=(value:unknown)=>Buffer.byteLength(encoded(value));
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const roles=['user','assistant','toolResult','system','control','custom'] as const;
type Counts={messages:number;jsonBytes:number;textBytes:number;thinkingBytes:number;imageBlocks:number;toolCalls:number;argumentBytes:number};
const empty=():Counts=>({messages:0,jsonBytes:0,textBytes:0,thinkingBytes:0,imageBlocks:0,toolCalls:0,argumentBytes:0});

/** Size metadata for the prepared SDK Context, not provider wire bytes, tokens,
 * cash or cache attribution. Never persist prompt text, arguments or image data. */
export function requestContextShape(context:Context){
  const groups:Record<string,Counts>={};
  for(const message of context.messages){
    const role=roles.includes(message.role as typeof roles[number])?message.role:'other';
    const group=groups[role]??=empty();group.messages++;group.jsonBytes+=bytes(message);
    const value=message as unknown as {content?:unknown};
    if(typeof value.content==='string')group.textBytes+=Buffer.byteLength(value.content);
    else if(Array.isArray(value.content))for(const block of value.content){
      if(!block||typeof block!=='object')continue;
      if(block.type==='text'&&typeof block.text==='string')group.textBytes+=Buffer.byteLength(block.text);
      if(block.type==='thinking'&&typeof block.thinking==='string')group.thinkingBytes+=Buffer.byteLength(block.thinking);
      if(block.type==='image')group.imageBlocks++;
      if(block.type==='toolCall'){group.toolCalls++;group.argumentBytes+=bytes(block.arguments);}
    }
  }
  const tools=getCurrentTools(context.messages);
  const contextJson=encoded(context),toolsJson=encoded(tools);
  return {schema:'mira-prepared-context-shape-v1',contextHash:hash(contextJson),contextJsonBytes:Buffer.byteLength(contextJson),
    messageCount:context.messages.length,roles:groups,
    ...(typeof context.systemPrompt==='string'?{systemPromptBytes:Buffer.byteLength(context.systemPrompt)}:{}),
    tools:{count:tools.length,jsonBytes:Buffer.byteLength(toolsJson),hash:hash(toolsJson)}};
}
