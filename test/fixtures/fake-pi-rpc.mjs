// Offline stand-in for `pi --mode rpc`: one real child process, no network, no model.
// Each prompt writes FAKE_PI_EDIT (path=content) into the cwd, then reports one assistant turn under the requested model.
// FAKE_PI_PROMPT_OUT, when set, receives each prompt as one JSON line so tests can see what the child was told.
import {createHash} from 'node:crypto';
import {writeFileSync,appendFileSync,readFileSync,existsSync} from 'node:fs';
import {createInterface} from 'node:readline';

const argv=process.argv.slice(2);
const requested=argv[argv.indexOf('--model')+1]??'';
const [provider,...rest]=requested.replace(/:[a-z]+$/,'').split('/');
const emit=event=>process.stdout.write(JSON.stringify(event)+'\n');
let turn=0;
createInterface({input:process.stdin}).on('line',line=>{
  if(!line.trim())return;const msg=JSON.parse(line);
  if(msg.type==='set_auto_retry'){emit({id:msg.id,type:'response',command:'set_auto_retry',success:true});return;}
  if(msg.type!=='prompt')return;
  turn++;emit({id:msg.id,type:'response',command:'prompt',success:true});emit({type:'agent_start'});
  if(process.env.FAKE_PI_PROMPT_OUT)appendFileSync(process.env.FAKE_PI_PROMPT_OUT,JSON.stringify(msg.message)+'\n');
  if(process.env.FAKE_PI_IMAGES_OUT)appendFileSync(process.env.FAKE_PI_IMAGES_OUT,JSON.stringify((msg.images??[]).map(image=>({mimeType:image.mimeType,sha256:createHash('sha256').update(Buffer.from(image.data,'base64')).digest('hex')})))+'\n');
  const edit=process.env.FAKE_PI_EDIT,reviewer=argv.includes('--no-tools');
  // FAKE_PI_REVIEW_CRASH=<marker path>: the first reviewer to see no marker creates it and dies mid-turn.
  const crash=process.env.FAKE_PI_REVIEW_CRASH;
  if(reviewer&&crash&&!existsSync(crash)){writeFileSync(crash,'crashed');process.exit(1);}
  if(reviewer){emit({type:'message_end',message:{role:'assistant',provider,model:rest.join('/'),stopReason:'stop',
    usage:{input:500,output:40,cacheRead:0,cacheWrite:0,totalTokens:540,cost:{total:0}},
    content:[{type:'text',text:'Checked against the task. '+(process.env.FAKE_PI_VERDICT??'{"verdict":"approved","feedback":""}')}]}});
    emit({type:'agent_end',messages:[]});return;}
  if(edit){const i=edit.indexOf('=');emit({type:'tool_execution_start',toolName:'write'});
    writeFileSync(edit.slice(0,i),edit.slice(i+1).replace('{turn}',String(turn)));emit({type:'tool_execution_end',toolName:'write',isError:false});}
  if(process.env.FAKE_PI_COPY_MARKDOWN)writeFileSync('note.md',readFileSync(process.env.FAKE_PI_COPY_MARKDOWN,'utf8'));
  emit({type:'message_end',message:{role:'assistant',provider,model:rest.join('/'),stopReason:'stop',
    usage:{input:200,output:30,cacheRead:1800,cacheWrite:0,totalTokens:2030,cost:{total:0}},content:[{type:'text',text:process.env.FAKE_PI_RESPONSE??'edited turn '+turn}]}});
  emit({type:'agent_end',messages:[]});
});
