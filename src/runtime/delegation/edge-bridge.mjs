import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';

const binary=resolve(import.meta.dirname,'../../../target/release',process.platform==='win32'?'mira-edge.exe':'mira-edge');
const start=(args,signal)=>spawn(binary,args,{windowsHide:true,signal,env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}});

/** Only the host reads files. The Rust process receives plain data and has no model credentials. */
export function runEdge(input,signal,command=''){
  return new Promise((accept,reject)=>{
    const child=start(command?[command]:[],signal);
    const out=[],err=[];
    child.on('error',reject);
    child.stdin.on('error',reject);
    child.stdout.on('data',data=>out.push(data));
    child.stderr.on('data',data=>err.push(data));
    child.once('close',code=>{
      if(code!==0)return reject(Error(Buffer.concat(err).toString().trim()||'edge-search-failed'));
      try{accept(JSON.parse(Buffer.concat(out).toString()));}catch(error){reject(error);}
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/** Rust schedules. Only this host adapter can submit an authorized model request. */
export async function runEdgeBatch(input,infer,signal){
  const child=start(['batch'],signal),err=[];
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.on('error',e=>err.push(e.message));
  child.stdin.on('error',e=>err.push(e.message));
  child.stderr.setEncoding('utf8').on('data',s=>err.push(s));
  const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
  let result,step=0;
  try{
    send(input);
    for await(const line of lines){
      const event=JSON.parse(line);
      if(event.kind==='done'){result=event;break;}
      if(event.kind!=='infer'||event.index!==step++||step>16||!input.sources[event.source]||typeof event.brief!=='string')
        throw Error('invalid-edge-batch-step');
      send(await infer(event));
    }
    child.stdin.end();
    const code=await closed;
    signal?.throwIfAborted();
    if(code!==0||!result)throw Error(err.join('').trim()||'edge-batch-incomplete');
    return result;
  }finally{
    lines.close();
    if(child.exitCode===null)child.kill();
  }
}
