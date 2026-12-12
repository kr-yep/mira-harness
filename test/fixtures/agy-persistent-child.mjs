import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const model=process.argv[process.argv.indexOf('--model')+1];
const rejection=process.argv.find(arg=>arg.startsWith('--reject-model='))?.split('=')[1];
const conversation=process.argv.includes('--conversation')?process.argv[process.argv.indexOf('--conversation')+1]:randomUUID();let turns=0;
let lateEvent;
process.on('message',message=>{
 if(message==='emit-late-result'&&lateEvent){process.stdout.write(lateEvent);lateEvent=undefined;}
});
if(!rejection||rejection==='activity')process.stdout.write(JSON.stringify({event:'init',init:{model},conversation_id:conversation})+'\n');
for await(const line of createInterface({input:process.stdin})){
 const input=JSON.parse(line);turns++;
 if(rejection){
  const result={status:rejection==='timeout-status'?'TIMEOUT':'ERROR',num_turns:0,usage:{input_tokens:0,output_tokens:0,total_tokens:0}};
  if(rejection==='activity')process.stdout.write(JSON.stringify({event:'tool',name:'view_file'})+'\n');
  if(rejection==='turns')result.num_turns=1;
  if(rejection==='tokens')result.usage.total_tokens=5;
  if(rejection!=='stderr')result.error='invalid model selection';
  process.stdout.write(JSON.stringify({event:'result',result})+'\n');
  if(rejection==='stderr')process.stderr.write(model+' is not recognized as a known model');
  if(rejection==='quota')process.stderr.write('subscription quota exhausted');
  if(rejection==='resource-exhausted')process.stderr.write('RESOURCE_EXHAUSTED');
  process.exitCode=1;process.stdin.destroy();break;
 }
 if(input.message.content.startsWith('write-v2'))writeFileSync('src/source.txt','v2');
 if(input.message.content.startsWith('write-v3-unknown')){writeFileSync('src/source.txt','v3');process.stdout.write('{broken\n');continue;}
 if(input.message.content==='hang')continue;
 if(input.message.content==='malformed'){process.stdout.write('{broken\n');continue;}
 process.stdout.write(JSON.stringify({event:'tool',name:'view_file',turn:turns})+'\n');
 const event=JSON.stringify({event:'result',result:{status:'SUCCESS',response:input.message.content,
  conversation_id:conversation,num_turns:turns,usage:{input_tokens:turns*2,output_tokens:turns*3,total_tokens:turns*5}}})+'\n';
 if(input.message.content==='duplicate')process.stdout.write(event+event);
 else if(input.message.content==='late-duplicate'){
  process.stdout.write(event);
  if(process.connected)lateEvent=event;else setTimeout(()=>process.stdout.write(event),100);
 }
 else {const bytes=Buffer.from(event);for(let i=0;i<bytes.length;i+=3)process.stdout.write(bytes.subarray(i,i+3));}
}
