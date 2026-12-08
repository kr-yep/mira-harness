// Offline native-process fixture. Preserve provider turn counters across a local restart.
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const arg=name=>process.argv[process.argv.indexOf(name)+1];
const conversation=process.argv.includes('--conversation')?arg('--conversation'):randomUUID();
if(!/^[a-f0-9-]{36}$/.test(conversation))throw Error('invalid-fixture-conversation');
const file='provider-turns-'+conversation+'.json';
let turns=existsSync(file)?JSON.parse(readFileSync(file,'utf8')).turns:0,last;
process.on('message',message=>{if(message==='late-result'&&last){process.stdout.write(last);process.send?.('late-result-sent');}});
process.stdout.write(JSON.stringify({event:'init',init:{model:arg('--model')},conversation_id:conversation})+'\n');
for await(const line of createInterface({input:process.stdin})){
  const input=JSON.parse(line);turns++;writeFileSync(file,JSON.stringify({turns}));
  last=JSON.stringify({event:'result',result:{status:'SUCCESS',response:input.message.content,
    conversation_id:conversation,num_turns:turns,usage:{input_tokens:turns*2,output_tokens:turns*3,total_tokens:turns*5}}})+'\n';
  process.stdout.write(last);
}
