let input='';
for await (const chunk of process.stdin) input+=chunk;
const request=JSON.parse(input);
if(request.event!=='user'||typeof request.message.content!=='string')process.exit(2);
const mode=process.env.MIRA_FIXTURE_MODE;
const conversation='01234567-89ab-cdef-0123-456789abcdef';
const result={conversation_id:conversation,status:'SUCCESS',response:request.message.content,
  num_turns:1,usage:{input_tokens:2,output_tokens:3,total_tokens:5}};
if(mode==='hang'){setInterval(()=>{},1000);}
else if(mode==='overflow'){process.stdout.write('x'.repeat(3*1024*1024));}
else{
 if(mode==='empty')result.response='';
 if(mode==='usage')result.usage.total_tokens=-1;
 if(mode==='wrong-conversation')result.conversation_id='11234567-89ab-cdef-0123-456789abcdef';
 if(mode==='denied')process.stderr.write('command permission auto-denied');
 if(mode==='quota')process.stderr.write('RESOURCE_EXHAUSTED quota exhausted');
 if(mode==='timeout')process.stderr.write('print timed out');
 if(mode==='malformed')process.stdout.write('not JSON\n');
 let out=JSON.stringify({event:'init',conversation_id:conversation,
   init:{model:mode==='wrong-model'?'different-model':'claude-sonnet-5-5-high'}})+'\n'+JSON.stringify({event:'result',result})+'\n';
 if(mode==='duplicate')out+=JSON.stringify({event:'result',result})+'\n';
 if(mode==='split'){
   const bytes=Buffer.from(out);
   for(let i=0;i<bytes.length;i+=2)process.stdout.write(bytes.subarray(i,i+2));
 }else process.stdout.write(out);
 if(mode==='exit')process.exitCode=2;
}
