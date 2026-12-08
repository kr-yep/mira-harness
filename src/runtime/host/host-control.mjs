import {createServer,createConnection} from 'node:net';
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {realpathSync,existsSync} from 'node:fs';
import {resolve,dirname,basename} from 'node:path';

const hash=value=>createHash('sha256').update(value).digest();
export function hostEndpoint(directory){
  const tail=[];let parent=resolve(directory);
  while(!existsSync(parent)){tail.unshift(basename(parent));const next=dirname(parent);if(next===parent)throw Error('invalid-host-directory');parent=next;}
  const canonical=resolve(realpathSync(parent),...tail),key=hash(process.platform==='win32'?canonical.toLowerCase():canonical).toString('hex');
  if(process.platform==='win32')return '\\\\.\\pipe\\mira-host-'+key;
  if(process.platform==='linux')return '\0mira-host-'+key;
  throw Error('managed-host-platform-unsupported');
}
export function hostControlToken(accessCode){
  if(typeof accessCode!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(accessCode))throw Error('strong-web-access-code-required');
  return hash('mira-local-host-control:'+accessCode).toString('hex');
}

/** Kernel-owned endpoint is the lease, not a PID file. The lease must outlive all open execution stores. */
export async function acquireHostControl(directory,{token=randomBytes(32).toString('hex'),status=()=>({state:'running',kind:'terminal'}),stop}={}){
  const endpoint=hostEndpoint(directory),tokenHash=hash(token),instanceId=randomUUID(),sockets=new Set();let closed;
  const server=createServer(socket=>{
    sockets.add(socket);socket.setEncoding('utf8');socket.setTimeout(3000,()=>socket.destroy());socket.on('error',()=>{});
    socket.once('close',()=>sockets.delete(socket));let text='',handled=false;
    socket.on('data',chunk=>{
      if(handled)return;text+=chunk;if(Buffer.byteLength(text)>2048){handled=true;socket.destroy();return;}
      if(!text.includes('\n'))return;handled=true;
      try{
        const input=JSON.parse(text.slice(0,text.indexOf('\n')));
        if(typeof input.token!=='string'||!timingSafeEqual(hash(input.token),tokenHash))throw Error('host-control-auth-required');
        if(input.command!=='status'&&input.command!=='stop')throw Error('invalid-host-control-command');
        if(input.command==='stop'){
          if(!stop)throw Error('host-not-managed');
          if(input.instanceId!==instanceId)throw Error('host-instance-changed');
        }
        const result={...status(),instanceId,pid:process.pid};
        if(input.command==='stop')result.state='stopping';
        socket.end(JSON.stringify(result)+'\n',()=>{if(input.command==='stop')stop();});
      }catch(error){socket.end(JSON.stringify({error:error instanceof Error?error.message:'invalid-host-control-request'})+'\n');}
    });
  });
  server.maxConnections=8;
  try{await new Promise((done,reject)=>{server.once('error',reject);server.listen(endpoint,()=>{server.removeListener('error',reject);done();});});}
  catch(error){if(['EADDRINUSE','EACCES'].includes(error.code))throw Error('host-already-running-or-unavailable');throw error;}
  return {instanceId,endpoint,assertOpen:()=>{if(closed||!server.listening)throw Error('host-lease-not-open');},close:()=>closed??=new Promise((done,reject)=>{
    server.close(error=>error?reject(error):done());
    // Let an already-written stop receipt drain; unread clients still cannot delay shutdown.
    for(const socket of sockets)if(!socket.writableEnded)socket.destroy();
  })};
}

export async function requestHostControl(directory,token,command='status',instanceId){
  return new Promise((done,reject)=>{
    const socket=createConnection(hostEndpoint(directory));let text='',settled=false;
    const finish=(error,result)=>{if(settled)return;settled=true;socket.destroy();error?reject(error):done(result);};
    socket.setEncoding('utf8');socket.setTimeout(3000,()=>finish(Error('host-control-timeout')));
    socket.once('connect',()=>socket.write(JSON.stringify({token,command,instanceId})+'\n'));
    socket.once('error',error=>{if(['ENOENT','ECONNREFUSED'].includes(error.code))finish(null,{state:'offline'});else finish(error);});
    socket.on('data',chunk=>{
      text+=chunk;if(Buffer.byteLength(text)>8192){finish(Error('host-control-response-too-large'));return;}
      if(!text.includes('\n'))return;
      try{const result=JSON.parse(text.slice(0,text.indexOf('\n')));if(result.error)throw Error(result.error);finish(null,result);}catch(error){finish(error);}
    });
    socket.once('end',()=>{if(!settled)finish(Error('host-control-response-incomplete'));});
  });
}
