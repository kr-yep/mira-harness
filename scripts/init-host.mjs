import {mkdirSync,writeFileSync,realpathSync,existsSync,lstatSync} from 'node:fs';
import {resolve,dirname,relative,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createMainConnection} from '../src/runtime/providers/main-connection.ts';
import {createWebAccess} from './web.mjs';

const repository=fileURLToPath(new URL('..',import.meta.url));
const inside=(child,parent)=>{const rel=relative(parent,child);return !rel||(rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel));};
const positive=(value,label)=>{if(!/^[1-9][0-9]*$/.test(String(value))||!Number.isSafeInteger(Number(value)))throw Error('invalid-'+label);return Number(value);};

/** Create a new, separate owner's profile. Never start services, log in, infer, or renew old grants. */
export function initializeHost(args,{now=Date.now()}={}){
  const edge=args.includes('--edge');
  if(edge)args=args.toSpliced(args.indexOf('--edge'),1);
  const allowed=['--directory','--provider','--model','--max-calls','--expires-at','--thinking','--pi-cli',
    '--base-url','--context-window','--max-tokens','--served-model','--api-key-file'];
  const values=new Map();
  for(let i=0;i<args.length;i++){
    if(!allowed.includes(args[i])||!args[i+1]||args[i+1].startsWith('--')||values.has(args[i]))throw Error('invalid-arguments');
    values.set(args[i],args[++i]);
  }
  const required=key=>{const value=values.get('--'+key);if(!value)throw Error('required-'+key);return value;};
  const regular=key=>{const path=realpathSync(resolve(required(key)));if(!lstatSync(path).isFile())throw Error(key+'-must-be-file');return path;};
  const directory=resolve(required('directory'));
  const parent=realpathSync(dirname(directory)); // Parent must already exist; refuse redirected destinations.
  const canonical=value=>process.platform==='win32'?value.toLowerCase():value;
  if(canonical(parent)!==canonical(dirname(directory))||inside(directory,realpathSync(repository)))throw Error('profile-must-be-outside-checkout');
  if(existsSync(directory))throw Error('profile-already-exists');
  const provider=required('provider'),model=required('model'),thinking=required('thinking');
  if(!['local-openai','openai-codex','anthropic'].includes(provider))throw Error('unsupported-provider');
  if(!/^[A-Za-z0-9._-]{1,160}$/.test(model))throw Error('invalid-model');
  if(!['none','minimal','low','medium','high','xhigh','max','ultra'].includes(thinking))throw Error('invalid-thinking');
  if(model==='gpt-6.1-sol'&&['none','minimal'].includes(thinking))throw Error('unsupported-main-thinking');
  const maxCalls=positive(required('max-calls'),'max-calls'),expiry=required('expires-at');
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiry))throw Error('expires-at-must-be-utc-iso');
  const expiresAt=Date.parse(expiry);
  if(!Number.isSafeInteger(expiresAt)||expiresAt<=now)throw Error('expiry-must-be-future');
  if(new Date(expiresAt).toISOString()!==(expiry.includes('.')?expiry:expiry.replace('Z','.000Z')))
    throw Error('expires-at-invalid-calendar-date');
  const config={directory:'state',workId:'personal-'+randomUUID(),sources:[],thinking,
    inputFiles:{format:'utf8-text',maxBytes:1048576,allowedExtensions:['.txt','.md','.csv','.json']},
    grant:{id:'owner-'+randomUUID(),provider,model,maxCalls,expiresAt}};
  const localKeys=['--base-url','--context-window','--max-tokens','--served-model','--api-key-file'];
  if(provider==='local-openai'){
    if(values.has('--pi-cli'))throw Error('pi-cli-not-used-by-local-main');
    config.localMain={baseUrl:required('base-url'),model,contextWindow:positive(required('context-window'),'context-window'),
      maxTokens:positive(required('max-tokens'),'max-tokens'),reasoning:thinking,sampling:model==='Qwen3.8-27B'?'qwen3.8-official-v1':'qwen4-official-v1'};
    if(values.has('--served-model')||values.has('--api-key-file'))config.localMain.server={kind:model==='Qwen3.8-27B'?'vllm':'llama-cpp',
      servedModel:required('served-model'),apiKeyFile:regular('api-key-file')};
    if(config.localMain.server&&inside(config.localMain.server.apiKeyFile,realpathSync(repository)))throw Error('api-key-must-be-outside-checkout');
  }else{
    if(localKeys.some(key=>values.has(key)))throw Error('local-options-not-used-by-subscription-main');
    config.piCli=regular('pi-cli');
  }
  // Existing provider adapter owns model/profile validation. Construction does not authenticate or connect.
  const connection=createMainConnection({provider,model,piCli:config.piCli,localMain:config.localMain});
  if(!connection.models.getModel(provider,model))throw Error('model-not-in-installed-catalog');
  mkdirSync(directory,{mode:0o700}); // Exclusive reservation; a competing initializer cannot overwrite anything.
  if(edge){
    const root=resolve(directory,'workspace');
    mkdirSync(resolve(root,'inbox','public'),{recursive:true});
    mkdirSync(resolve(root,'documents'));
    writeFileSync(resolve(root,'documents','notes.md'),'# Notes\n',{flag:'wx'});
    config.workspace={root:'workspace',files:['documents/notes.md'],writablePaths:['documents/notes.md'],
      execution:'trusted-local',filePolicy:{readableRoots:['inbox','documents'],writableRoots:[],
        allowedExtensions:config.inputFiles.allowedExtensions,excludedPaths:[],maxFiles:128},
      checks:[{id:'text',description:'Check workspace text and JSON',executable:process.execPath,
        args:[resolve(repository,'scripts','check-web-workspace.mjs')],timeoutMs:5000}]};
  }
  writeFileSync(resolve(directory,'host.json'),JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
  createWebAccess(resolve(directory,'access.json'));
  return {state:'profile-created',config:resolve(directory,'host.json'),accessFile:resolve(directory,'access.json'),
    inferenceCalls:0,servicesStarted:0,limitation:edge?'Edge workspace created. No worker grants or model services enabled.':
      'Initial chat/text-upload profile only; workspace, delegates, PDF tools and private remote access require separate configuration.'};
}

export function runInitHost(args=process.argv.slice(2)){
  if(!args.length||args.includes('--help')){
    console.log('Optional --edge creates a workspace with a read-only inbox and a writable documents/notes.md.');
    console.log('Mira init-host --directory <NEW directory outside checkout> --provider local-openai|openai-codex|anthropic --model <exact ID> --thinking <effort> --max-calls <count> --expires-at <UTC ISO>\nLocal: --base-url http://127.0.0.1:PORT/v1 --context-window <tokens> --max-tokens <tokens> [--served-model <vLLM name> --api-key-file <file>]\nSubscription: --pi-cli <existing Pi CLI entry file>\nCreates a new private profile only. No service, GPU, login or inference is started. Never reuse another owner\'s profile.');return;
  }
  console.log(JSON.stringify(initializeHost(args),null,2));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{runInitHost();}catch(error){console.error(error.message);process.exitCode=1;}
