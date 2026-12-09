import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {fetchImageToWorkspace,validateImageFetchConfig} from '../src/runtime/web/image-fetch.ts';

const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const rpcError=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});

export const IMAGE_FETCH_TOOLS=[
  {
    name:'fetch_image',
    description:'Download an image (png/jpg/webp/gif) from an allowlisted public HTTPS/HTTP URL into the workspace image folder. Returns {path, size, mime}.',
    inputSchema:{
      type:'object',
      properties:{
        url:{type:'string',minLength:1,description:'Allowlisted http/https image URL.'},
        filename:{type:'string',minLength:1,maxLength:120,description:'Output filename only (no slashes or ..), e.g. mascot.png'},
      },
      required:['url','filename'],
      additionalProperties:false,
    },
  },
];

export function parseImageFetchCliArgs(argv){
  let workspaceRoot='';
  let outputDir;
  let maxBytes;
  let timeoutMs;
  const allowedDomains=[];
  for(let i=0;i<argv.length;i++){
    const flag=argv[i];
    const next=argv[i+1];
    if(!next)throw Error('invalid-image-fetch-cli-args');
    if(flag==='--workspace-root'){workspaceRoot=next;i++;}
    else if(flag==='--output-dir'){outputDir=next;i++;}
    else if(flag==='--allow-domain'){allowedDomains.push(next);i++;}
    else if(flag==='--max-bytes'){maxBytes=Number(next);i++;}
    else if(flag==='--timeout-ms'){timeoutMs=Number(next);i++;}
    else throw Error('invalid-image-fetch-cli-args');
  }
  if(!workspaceRoot)throw Error('invalid-image-fetch-cli-args');
  const config=validateImageFetchConfig({
    enabled:true,
    allowedDomains,
    ...(outputDir!==undefined?{outputDir}:{}),
    ...(maxBytes!==undefined?{maxBytes}:{}),
    ...(timeoutMs!==undefined?{timeoutMs}:{}),
  });
  if(!config)throw Error('invalid-image-fetch-config');
  return {workspaceRoot:resolve(workspaceRoot),config};
}

export async function handleImageFetchMcpRequest(msg,options){
  const {id,method,params}=msg;
  if(msg.jsonrpc!=='2.0'||typeof method!=='string'||(id!==undefined&&id!==null&&typeof id!=='string'&&typeof id!=='number'))
    return rpcError(null,-32600,'Invalid Request');
  if(id===undefined||method==='notifications/initialized')return undefined;
  const reply=result=>({jsonrpc:'2.0',id,result});
  switch(method){
    case 'initialize':
      return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'mira_image_fetch',version:'1.0.0'}});
    case 'tools/list':
      return reply({tools:IMAGE_FETCH_TOOLS});
    case 'tools/call':{
      const result=(value,isError)=>reply({content:[{type:'text',text:JSON.stringify(value)}],isError});
      try{
        const args=object(params)&&object(params.arguments)?params.arguments:undefined;
        if(!object(params)||!args)throw Error('invalid-tool-arguments');
        if(params.name!=='fetch_image')throw Error('unknown-image-fetch-tool');
        if(typeof args.url!=='string'||typeof args.filename!=='string')throw Error('invalid-tool-arguments');
        const download=options.fetchImage??fetchImageToWorkspace;
        return result(await download({url:args.url,filename:args.filename},options.config,options.workspaceRoot),false);
      }catch(error){
        return result({error:error instanceof Error?error.message:String(error)},true);
      }
    }
    default:return rpcError(id,-32601,'Method not found');
  }
}

async function serve(){
  const {workspaceRoot,config}=parseImageFetchCliArgs(process.argv.slice(2));
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of lines){
    let msg;
    try{msg=JSON.parse(line);}catch{
      process.stdout.write(JSON.stringify(rpcError(null,-32700,'Parse error'))+'\n');
      continue;
    }
    const response=object(msg)
      ?await handleImageFetchMcpRequest(msg,{workspaceRoot,config})
      :rpcError(null,-32600,'Invalid Request');
    if(response!==undefined)process.stdout.write(JSON.stringify(response)+'\n');
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  await serve().catch(()=>{process.stderr.write('mira_image_fetch: invalid configuration\n');process.exitCode=1;});
}
