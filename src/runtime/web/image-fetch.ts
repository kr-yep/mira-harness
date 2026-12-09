import {existsSync,lstatSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import {request as httpRequest,type ClientRequest,type IncomingMessage,type RequestOptions} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {extname,join,resolve,sep} from 'node:path';
import {assertSafePublicUrl,validateWebToolsConfig,type ValidatedWebToolsConfig} from './web-tools.ts';

export type ImageFetchConfig={
  enabled:boolean;
  allowedDomains:string[];
  outputDir?:string;
  maxBytes?:number;
  timeoutMs?:number;
};

export type ValidatedImageFetchConfig={
  enabled:true;
  allowedDomains:string[];
  outputDir:string;
  maxBytes:number;
  timeoutMs:number;
};

export type FetchImageResult={
  path:string;
  size:number;
  mime:string;
};

type Lookup=(host:string,options:{all:true;verbatim:true})=>Promise<readonly {address:string;family:number}[]>;
type Request=(url:URL,options:RequestOptions,onResponse:(value:IncomingMessage)=>void)=>ClientRequest;
export type ImageFetchDependencies={lookup?:Lookup;request?:Request;signal?:AbortSignal};

const DEFAULT_OUTPUT_DIR='documents/images';
const DEFAULT_MAX_BYTES=5*1024*1024;
const MAX_ALLOWED_BYTES=20*1024*1024;
const DEFAULT_TIMEOUT_MS=15000;
const REDIRECTS=new Set([301,302,303,307,308]);
const CONFIG_KEYS=new Set(['enabled','allowedDomains','outputDir','maxBytes','timeoutMs']);
const RESERVED_WINDOWS=/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const MIME_TO_EXTS:Record<string,readonly string[]>={
  'image/png':['.png'],
  'image/jpeg':['.jpg','.jpeg'],
  'image/webp':['.webp'],
  'image/gif':['.gif'],
};
const ALLOWED_EXTS=new Set(Object.values(MIME_TO_EXTS).flat());
const EXT_TO_MIME=Object.fromEntries(Object.entries(MIME_TO_EXTS).flatMap(([mime,exts])=>exts.map(ext=>[ext,mime])));
export function imageMimeForExtension(ext:string):string|undefined{return EXT_TO_MIME[ext.toLowerCase()];}

const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const pathKey=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
const inside=(file:string,root:string)=>pathKey(file)===pathKey(root)||pathKey(file).startsWith(pathKey(root)+sep);
const nodeRequest:Request=(url,options,onResponse)=>(url.protocol==='https:'?httpsRequest:httpRequest)(url,options,onResponse);

function validOutputDir(outputDir:unknown):outputDir is string{
  if(typeof outputDir!=='string'||!outputDir||outputDir.length>120||outputDir.startsWith('/')||outputDir.endsWith('/')||/[\\:\x00-\x1f\x7f]/.test(outputDir))
    return false;
  const parts=outputDir.split('/');
  return parts.every(part=>!!part&&part!=='.'&&part!=='..'&&!part.startsWith('.')&&!/~\d+(?:\.|$)/.test(part));
}

export function validateImageFetchConfig(input:unknown):ValidatedImageFetchConfig|undefined{
  if(input===undefined)return undefined;
  const invalid=()=>Error('invalid-image-fetch-config');
  if(!object(input)||Object.keys(input).some(key=>!CONFIG_KEYS.has(key)))throw invalid();
  const {enabled,allowedDomains,outputDir=DEFAULT_OUTPUT_DIR,maxBytes=DEFAULT_MAX_BYTES,timeoutMs=DEFAULT_TIMEOUT_MS}=input;
  if(typeof enabled!=='boolean'||!validOutputDir(outputDir)||
    typeof maxBytes!=='number'||!Number.isInteger(maxBytes)||maxBytes<1024||maxBytes>MAX_ALLOWED_BYTES)
    throw invalid();
  let web:ValidatedWebToolsConfig|undefined;
  try{web=validateWebToolsConfig({enabled:true,allowedDomains,timeoutMs});}catch{throw invalid();}
  if(!web||web.allowedDomains.length===0||web.allowedDomains.length>64)throw invalid();
  if(!enabled)return undefined;
  return {enabled:true,allowedDomains:web.allowedDomains,outputDir,maxBytes,timeoutMs:web.timeoutMs};
}

export function validateImageFilename(filename:unknown):{filename:string;ext:string}{
  if(typeof filename!=='string')throw Error('image-invalid-filename');
  const trimmed=filename.trim();
  if(!trimmed||trimmed!==filename||trimmed.length>120||trimmed.startsWith('.')||trimmed.endsWith('.')||
    /[\\/:*?"<>|\x00-\x1f\x7f]/.test(trimmed)||trimmed.includes('..')||/~\d+(?:\.|$)/.test(trimmed)||
    RESERVED_WINDOWS.test(trimmed))
    throw Error('image-invalid-filename');
  const ext=extname(trimmed).toLowerCase();
  if(!ALLOWED_EXTS.has(ext))throw Error('image-unsupported-extension');
  return {filename:trimmed,ext};
}

function normalizeImageMime(header:string|undefined):string{
  const raw=(header??'').split(';',1)[0]!.trim().toLowerCase();
  return raw==='image/jpg'?'image/jpeg':raw;
}

export function matchesMagicBytes(buffer:Buffer,mime:string):boolean{
  if(mime==='image/png'){
    return buffer.length>=8&&buffer[0]===0x89&&buffer[1]===0x50&&buffer[2]===0x4e&&buffer[3]===0x47&&
      buffer[4]===0x0d&&buffer[5]===0x0a&&buffer[6]===0x1a&&buffer[7]===0x0a;
  }
  if(mime==='image/jpeg'){
    return buffer.length>=3&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff;
  }
  if(mime==='image/gif'){
    if(buffer.length<6)return false;
    const head=buffer.subarray(0,6).toString('ascii');
    return head==='GIF87a'||head==='GIF89a';
  }
  if(mime==='image/webp'){
    return buffer.length>=12&&buffer.subarray(0,4).toString('ascii')==='RIFF'&&buffer.subarray(8,12).toString('ascii')==='WEBP';
  }
  return false;
}

function resolveSafeOutputDir(workspaceRoot:string,outputDir:string):string{
  const rootStat=lstatSync(resolve(workspaceRoot));
  if(rootStat.isSymbolicLink()||!rootStat.isDirectory())throw Error('image-unsafe-output-dir');
  const realRoot=realpathSync(resolve(workspaceRoot));
  let cur=realRoot;
  for(const segment of outputDir.split('/')){
    cur=join(cur,segment);
    if(existsSync(cur)){
      const st=lstatSync(cur);
      if(st.isSymbolicLink()||!st.isDirectory())throw Error('image-unsafe-output-dir');
    }else{
      mkdirSync(cur);
    }
  }
  const realDir=realpathSync(cur);
  if(!inside(realDir,realRoot))throw Error('image-unsafe-output-dir');
  return realDir;
}

async function readBoundedBytes(response:IncomingMessage,maxBytes:number):Promise<Buffer>{
  const declared=Number(response.headers['content-length']);
  if(Number.isFinite(declared)&&declared>maxBytes){
    response.destroy();
    throw Error('image-too-large');
  }
  const chunks:Buffer[]=[];
  let size=0;
  for await(const raw of response as AsyncIterable<Buffer|string>){
    const chunk=Buffer.isBuffer(raw)?raw:Buffer.from(raw);
    size+=chunk.length;
    if(size>maxBytes){
      response.destroy();
      throw Error('image-too-large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

export async function fetchImageToWorkspace(
  input:{url:string;filename:string},
  config:ValidatedImageFetchConfig,
  workspaceRoot:string,
  deps:ImageFetchDependencies={},
):Promise<FetchImageResult>{
  if(typeof input?.url!=='string'||!input.url.trim())throw Error('web-url-invalid');
  const {filename,ext}=validateImageFilename(input.filename);
  const policy:ValidatedWebToolsConfig={
    enabled:true,allowedDomains:config.allowedDomains,blockedDomains:[],
    maxSearches:0,maxFetches:1,maxResponseBytes:65536,timeoutMs:config.timeoutMs,
    searchProvider:'duckduckgo',nativeSearch:false,hostTools:true,
  };
  const timeout=AbortSignal.timeout(config.timeoutMs);
  const abort=deps.signal?AbortSignal.any([deps.signal,timeout]):timeout;
  const request=deps.request??nodeRequest;

  let next=input.url;
  for(let hops=0;;hops++){
    if(abort.aborted)throw Error(timeout.aborted?'image-timeout':'image-aborted');
    let safe:{url:URL;pinnedAddress:string;pinnedFamily:number};
    try{safe=await assertSafePublicUrl(next,policy,deps.lookup);}
    catch(error){
      if(error instanceof Error&&error.message==='web-url-domain-not-allowed')throw Error('image-domain-not-allowed');
      throw error;
    }
    if(abort.aborted)throw Error(timeout.aborted?'image-timeout':'image-aborted');
    const response=await new Promise<IncomingMessage>((resolveReq,rejectReq)=>{
      const req=request(safe.url,{
        method:'GET',agent:false,family:safe.pinnedFamily,signal:abort,
        lookup:(_host,_options,cb)=>cb(null,safe.pinnedAddress,safe.pinnedFamily),
        headers:{'User-Agent':'Mira-ImageFetch/1.0 (personal-assistant)','Accept':'image/png,image/jpeg,image/webp,image/gif,*/*;q=0.1','Accept-Encoding':'identity'},
      },resolveReq);
      req.on('error',()=>{
        if(abort.aborted)rejectReq(Error(timeout.aborted?'image-timeout':'image-aborted'));
        else rejectReq(Error('image-request-failed'));
      });
      req.end();
    });
    const status=response.statusCode??0;
    const location=response.headers.location;
    if(REDIRECTS.has(status)&&location){
      response.destroy();
      if(hops>=5)throw Error('image-redirect-limit');
      const target=URL.parse(location,safe.url);
      if(!target)throw Error('web-url-invalid');
      next=target.href;
      continue;
    }
    if(status!==200){
      response.destroy();
      throw Error(`image-http-status:${status}`);
    }
    const mime=normalizeImageMime(response.headers['content-type']);
    const allowedExts=MIME_TO_EXTS[mime];
    if(!allowedExts){
      response.destroy();
      throw Error('image-unsupported-content-type');
    }
    if(!allowedExts.includes(ext)){
      response.destroy();
      throw Error('image-extension-mismatch');
    }
    const buffer=await readBoundedBytes(response,config.maxBytes);
    if(buffer.length===0)throw Error('image-empty');
    if(!matchesMagicBytes(buffer,mime))throw Error('image-invalid-bytes');

    const outDir=resolveSafeOutputDir(workspaceRoot,config.outputDir);
    const target=join(outDir,filename);
    if(existsSync(target))throw Error('image-file-exists');
    writeFileSync(target,buffer,{flag:'wx'});
    return {path:`${config.outputDir}/${filename}`,size:buffer.length,mime};
  }
}
