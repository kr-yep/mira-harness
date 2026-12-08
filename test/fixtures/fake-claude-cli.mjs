// Minimal stream-json stand-in for the native Claude CLI used by tool-less child routes (reviewers, discussants).
// Every user message gets one successful result: FAKE_CLAUDE_RESPONSE, or a default answer.
// FAKE_CLAUDE_PROMPT_OUT, when set, receives each user message as one JSON line so tests can see what the child was told.
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const argv=process.argv.slice(2);
const at=flag=>{const i=argv.indexOf(flag);return i>=0?argv[i+1]:undefined;};
const sessionId=at('--session-id')??at('--resume'),model=at('--model');
const emit=value=>process.stdout.write(JSON.stringify(value)+'\n');
createInterface({input:process.stdin}).on('line',line=>{
  let msg;try{msg=JSON.parse(line);}catch{return;}
  if(msg.type!=='user')return;
  if(process.env.FAKE_CLAUDE_PROMPT_OUT)appendFileSync(process.env.FAKE_CLAUDE_PROMPT_OUT,JSON.stringify(msg.message)+'\n');
  // FAKE_CLAUDE_EXIT: the CLI dies after reading the prompt, with no result (a transport failure).
  if(process.env.FAKE_CLAUDE_EXIT)process.exit(Number(process.env.FAKE_CLAUDE_EXIT));
  emit({type:'system',subtype:'init',session_id:sessionId,model,tools:[],mcp_servers:[]});
  emit({type:'result',subtype:'success',is_error:false,result:process.env.FAKE_CLAUDE_RESPONSE??'Claude answer.\nCONCLUSION: yes',session_id:sessionId,
    modelUsage:{[model]:{}},usage:{input_tokens:10,output_tokens:5}});
});
