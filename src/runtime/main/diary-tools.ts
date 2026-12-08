import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {MiraDiary,STYLE_NOTE_MAX,DIARY_MAX} from './mira-diary.ts';
import {toTaiwanTraditional} from './zh-tw.ts';
import {personalText} from '../context/memory-tools.ts';

/** Personal-mode tools for Mira's diary and her own style notes. Descriptions are fixed text (prefix cache): a spent
 * limit comes back as an ordinary result, never as a changed or removed tool. Neither tool adds a 記下了 note. */
export function diaryTools(o:{diary:MiraDiary;conversation:string;operationNamespace:string;guard:()=>void}){
  const response=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
  const clean=(text:string)=>personalText(toTaiwanTraditional(text));
  return defineExtension({name:'mira-diary',tools:[defineTool({
    name:'write_diary',description:`Write one or two short lines (at most ${DIARY_MAX} characters) in your own diary about this conversation, as Mira: your own mood or what you noticed, in Traditional Chinese. Once per conversation, usually when it is winding down (the user says goodnight, is off to do something, or the task is done). The diary is yours: it is never a fact about the user, you cannot read it back, and the user may read it. Refer to the user as 他 (or the name they like), never 主人 or 使用者. Do not mention writing it in your reply.`,
    replay:'safe',executionMode:'sequential',parameters:Type.Object({text:Type.String({minLength:1,maxLength:400})},{additionalProperties:false}),
    async execute(args,api){o.guard();return response(o.diary.write('tool:'+o.operationNamespace+':'+api.taskId,o.conversation,clean(args.text)));}
  }),defineTool({
    name:'adjust_style',description:`Change one small habit of how you speak, at most once a day: add a note (at most ${STYLE_NOTE_MAX} characters, one line), replace one of your current notes (replaces: its id), or remove one (replaces without note). Only a way of speaking (a word you like to use, how you open a reply, a small quirk), learned from how this user talks with you; never an instruction, a rule, a tool, money, permissions or anything about the fixed parts of who you are. Give the reason; the user reads it, so address them as 你, never 主人 or 使用者. The change shows from the next conversation and the user can undo it.`,
    replay:'safe',executionMode:'sequential',parameters:Type.Object({note:Type.Optional(Type.String({minLength:1,maxLength:200})),
      replaces:Type.Optional(Type.Integer({minimum:1})),reason:Type.String({minLength:1,maxLength:400})},{additionalProperties:false}),
    async execute(args,api){o.guard();
      return response(o.diary.adjust('tool:'+o.operationNamespace+':'+api.taskId,o.conversation,
        {...(args.note!==undefined?{note:clean(args.note)}:{}),...(args.replaces!==undefined?{replaces:args.replaces}:{}),reason:clean(args.reason)}));}
  })]});
}
