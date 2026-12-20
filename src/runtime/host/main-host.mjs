import {readFile} from 'node:fs/promises';
import {existsSync,lstatSync,realpathSync,mkdirSync} from 'node:fs';
import {resolve,dirname,basename,sep,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createMainConnection} from '../providers/main-connection.ts';
import {readPiOpenRouterCredential} from '../providers/pi-openrouter-auth.ts';
import {ProviderUsageMonitor,providerUsagePolicy} from '../usage/provider-usage-monitor.ts';
import {readPiOpenAIUsage,readAnthropicUsage,readClaudeCliUsage,combineAnthropicUsage,readAgyUsage,readOpenRouterUsage,agyGeminiWindows,agyThirdPartyObservation} from '../../usage/provider-usage.mjs';
import {localMainConnection} from '../providers/local-main-connection.ts';
import {loadSkillSources} from '../main/skill-sources.mjs';
import {digest} from '../main/main-journal.ts';
import {assertMemoryLocation} from '../context/context-memory.ts';
import {createOpenRouterHostWorker} from '../delegation/openrouter-host.ts';
import {minimizedWorkerPacket} from '../delegation/worker-egress.ts';
import {validateApprovedSourcePolicy} from '../delegation/approved-source-egress.ts';
import {validateTextUploadPolicy} from '../knowledge/input-file-format.ts';
import {validateDocumentInputPolicy} from '../documents/document-input-format.ts';
import {createDocumentHostRuntime} from '../documents/document-host-runtime.ts';
import {validateDisabledProviders,providerAllowed,agyModelAllowed,routerModelAllowed} from '../usage/provider-policy.ts';
import {assertAgentModels,agentQuotaRoute,isReviewRoute,isOneShotRoute,splitModel} from '../delegation/agent-workers.ts';
import {validatePrivacyRules} from '../privacy/privacy-filter.ts';
import {validateLocalReviewEndpoint} from '../delegation/review-sessions.ts';
import {QuotaReserveGate} from '../usage/quota-reserve.ts';
import {validateMcpServers} from '../mcp/mcp-client.ts';
import {expandHostModels} from '../delegation/model-families.ts';
import {validateWebToolsConfig} from '../web/web-tools.ts';
import {validateImageFetchConfig} from '../web/image-fetch.ts';
import {validatePermissionsConfig} from './permission-policy.ts';

/** Stored conversations, uploads and routes carry a project profileHash. Matching is by project id now; new records get this fixed label. */
const PROJECT_PROFILE_HASH='0'.repeat(64);
const canonical=path=>process.platform==='win32'?path.toLowerCase():path;
const inside=(file,root)=>{file=canonical(resolve(file));root=canonical(resolve(root));return file===root||file.startsWith(root+sep);};
function resolvedDestination(path){
  const tail=[];let parent=path;
  while(!existsSync(parent)){tail.unshift(basename(parent));const next=dirname(parent);if(next===parent)throw Error('invalid-host-path');parent=next;}
  return resolve(realpathSync(parent),...tail);
}
function assertHostControlFile(path,workspaceRoot){
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>1024*1024||canonical(realpathSync(path))!==canonical(path))
    throw Error('unsafe-host-control-file');
  for(const root of Array.isArray(workspaceRoot)?workspaceRoot:workspaceRoot?[workspaceRoot]:[])
    if(inside(path,realpathSync(resolve(root))))throw Error('host-control-file-must-be-outside-workspace');
}
/** Host control files are data, outside the model's writable workspace. */
export async function readHostJson(path,workspaceRoot){
  path=resolve(path);assertHostControlFile(path,workspaceRoot);
  const value=JSON.parse(await readFile(path,'utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid-host-config');return value;
}
const routedAgents=config=>(config.agentRoutes??[]).some(r=>Object.keys(r?.grant?.models??{}).some(m=>m.startsWith('openrouter/')));
const usesOpenRouter=config=>config.grant?.provider==='openrouter'||routedAgents(config);
/** Shared by the original Main CLI and the persistent service. Does not authenticate or infer. */
export function openRouterLimitMicros(config){
  // One cap for every OpenRouter use: an older profile's openRouterBudget.monthlyLimitMicros wins when present.
  if(config.openRouterBudget?.monthlyLimitMicros!==undefined)return config.openRouterBudget.monthlyLimitMicros;
  const usd=config.openRouterMonthlyLimitUsd??50;
  if(typeof usd!=='number'||!Number.isFinite(usd)||usd<=0||usd>50)throw Error('invalid-openrouter-monthly-limit');
  return Math.round(usd*1_000_000);
}
export async function loadMainHost(path){
  path=resolve(path);const config=await readHostJson(path);
  const webTools=validateWebToolsConfig(config.webTools);
  const imageFetch=validateImageFetchConfig(config.imageFetch);
  const validatedPermissions=validatePermissionsConfig(config.permissions);
  const disabledProviders=validateDisabledProviders(config.disabledProviders);
  if(!providerAllowed(disabledProviders,config.grant?.provider))throw Error('main-provider-disabled-by-owner');
  if(disabledProviders&&Object.values(config.openRouterWorker?.grant?.routes??{}).some(route=>!routerModelAllowed(disabledProviders,route)))
    throw Error('openrouter-provider-disabled-by-owner');
  const relative=value=>{if(typeof value!=='string'||!value.trim())throw Error('host-path-required');return resolve(dirname(path),value);};
  const entries=config.projects??[];
  if(!Array.isArray(entries)||entries.length>64)throw Error('invalid-host-projects');
  const seen=new Set();for(const entry of entries){
    if(!entry||typeof entry!=='object'||Array.isArray(entry)||
      Object.keys(entry).some(key=>!['id','title','sources','skills','workspace','memory','learning','modelLearning','knowledge','documents'].includes(key))||
      entry.documents!==undefined&&entry.documents!==true||
      typeof entry.id!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(entry.id)||seen.has(entry.id)||
      typeof entry.title!=='string'||!entry.title.trim()||entry.title.length>120||!Array.isArray(entry.sources))throw Error('invalid-host-project');
    seen.add(entry.id);
  }
  const directory=relative(config.directory);
  const recoveryPath=config.recoveryFile?relative(config.recoveryFile):undefined;
  const permissions={...validatedPermissions,protectedPaths:[path,directory,...(recoveryPath?[recoveryPath]:[])]};
  const documentEntries=entries.filter(entry=>entry.documents===true);
  if((config.documentRuntime!==undefined)!==(documentEntries.length>0)||
    (config.documentInput!==undefined)!==(documentEntries.length>0))throw Error('document-host-runtime-and-projects-required');
  if(config.documentRuntime!==undefined&&(!config.documentRuntime||typeof config.documentRuntime!=='object'||
    typeof config.documentRuntime.directory!=='string'))throw Error('invalid-document-host-runtime');
  if(config.documentInput!==undefined)validateDocumentInputPolicy(config.documentInput);
  let inputFileIntake;
  if(config.inputFiles!==undefined){
    const value=config.inputFiles;
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3||
      value.format!=='utf8-text'||!Object.keys(value).every(key=>['format','maxBytes','allowedExtensions'].includes(key)))
      throw Error('invalid-host-input-file-profile');
    const policy={maxBytes:value.maxBytes,allowedExtensions:value.allowedExtensions};
    validateTextUploadPolicy(policy);
    if(policy.maxBytes>4*1024*1024)throw Error('input-file-policy-exceeds-knowledge-storage');
    if(policy.allowedExtensions.some(ext=>['.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx'].includes(ext)))
      throw Error('input-files-require-qualified-text-format');
    // The current third-party filter is not semantic anonymization of uploaded private data.
    // Do not silently give that route the new source scope or alter an existing worker pool.
    if(config.openRouterWorker&&config.openRouterWorker.egress?.mode!=='approved-source-context')throw Error('input-files-require-private-worker-egress');
    if((config.workerGrant||config.localWorker)&&config.workerDataScope!=='official-task-context')
      throw Error('input-files-require-authorized-worker-scope');
    inputFileIntake={directory,policy:structuredClone(policy)};
  }
  const workspaceRoots=[...new Set([config,...entries].filter(item=>item.workspace).map(item=>relative(item.workspace.root)))];
  assertHostControlFile(path,workspaceRoots);
  for(const root of workspaceRoots)if(inside(resolvedDestination(directory),realpathSync(root)))throw Error('main-state-must-be-outside-workspace');
  const configuredRoutes=config.agentRoutes===undefined?undefined:parseAgentRoutes(config.agentRoutes,relative,workspaceRoots);
  if(configuredRoutes&&config.workerDataScope!=='official-task-context')throw Error('agent-routes-require-authorized-worker-scope');
  // Family entries ("openai-codex/sol@latest:high", "gemini-neon@latest-xhigh") become the newest listed model; retired exact
  // models are dropped (owner 2026-12-07: Mira should find current models itself). The cache lives with Mira's own state.
  const agyEntry=config.workerGrant?.executable??(Array.isArray(config.agentRoutes)?config.agentRoutes.find(r=>typeof r?.route==='string'&&r.route.startsWith('agy-'))?.executable:undefined);
  for(const note of await expandHostModels(config,{agyExecutable:agyEntry?relative(agyEntry):undefined,agyCacheFile:join(directory,'agy-models.json')}))
    console.warn('[models] '+note);
  const agentRoutes=config.agentRoutes?.map(item=>{
    const route=configuredRoutes.find(r=>r.route===item.route);
    route.grant.models=item.grant.models;
    assertAgentModels(route);
    for(const model of Object.keys(route.grant.models))
      if(!agentModelProviderAllowed(disabledProviders,route.kind,model))throw Error('agent-provider-disabled-by-owner');
    return route;
  });
  if(config.reviewPolicy!==undefined&&!agentRoutes)throw Error('review-policy-requires-agent-routes');
  const reviewPolicy=config.reviewPolicy===undefined?undefined:parseReviewPolicy(config.reviewPolicy);
  // Privacy mode terms (owner 2026-11-26). Absent: privacy mode still masks structured personal data.
  const privacyRules=config.privacyMode===undefined?undefined:validatePrivacyRules(config.privacyMode);
  const agentModels=(agentRoutes??[]).flatMap(r=>Object.keys(r.grant.models).map(model=>({kind:r.kind,model,quota:agentQuotaRoute(r.kind,model)})));
  const documentProcesses=new Map();
  const documentFactory=()=>{
    const runtimeConfig=config.documentRuntime;
    const toolPath=file=>typeof file==='string'&&file.trim()?resolvedDestination(relative(file)):file;
    const python=toolPath(runtimeConfig.python),converter=toolPath(runtimeConfig.converter);
    const tools=(runtimeConfig.toolchain?.files??[]).map(file=>({...file,path:toolPath(file.path)}));
    const files=[python,converter,...tools.map(file=>file.path)].filter(file=>typeof file==='string'&&file.trim());
    for(const root of workspaceRoots){if(inside(resolvedDestination(relative(runtimeConfig.directory)),realpathSync(root)))throw Error('document-runtime-must-be-outside-workspace');
      for(const file of files)if(inside(file,realpathSync(root)))throw Error('document-tool-must-be-outside-workspace');}
    return createDocumentHostRuntime({...runtimeConfig,python,converter,toolchain:{...runtimeConfig.toolchain,files:tools}},
      relative(runtimeConfig.directory),documentProcesses);
  };
  if(documentEntries.length&&!inputFileIntake)throw Error('document-input-requires-text-intake');
  if(config.documentInput&&config.documentInput.maxBytes>config.documentRuntime.profile?.pipeline?.maxSourceBytes)
    throw Error('document-input-exceeds-runtime-source-cap');
  if(config.mainModel!==undefined&&(typeof config.mainModel!=='string'||!config.mainModel.trim()||config.mainModel.length>160))throw Error('invalid-main-model');
  const {models,authorize,configIdentity,localContextCounter}=createMainConnection({provider:config.grant?.provider,
    model:config.mainModel??config.grant?.model,
    ...(config.piCli!==undefined?{piCli:relative(config.piCli)}:{}),localMain:config.localMain,
    ...(config.claudeCliMain!==undefined?{claudeCliMain:{...config.claudeCliMain,executable:relative(config.claudeCliMain.executable)}}:{}),
    ...(config.agyCliMain!==undefined?{agyCliMain:{...config.agyCliMain,executable:relative(config.agyCliMain.executable)}}:{}),
    // Paid Main: the owner's monthly cap (USD, default 50, at most 50), shared with any OpenRouter worker's ledger file.
    ...(config.grant?.provider==='openrouter'?{openrouterMain:{budgetPath:join(directory,'openrouter-budget.sqlite'),limitMicros:openRouterLimitMicros(config)}}:{})});
  // Passive shared telemetry is not an execution capability or a work-profile change.
  // No credentials, external probes or files are written until an explicit refresh.
  const quotaPolicy=config.providerUsage===false?undefined:providerUsagePolicy(config.providerUsage);
  const codexUsageCli=config.codexUsageCli===undefined?undefined:realpathSync(relative(config.codexUsageCli));
  if(codexUsageCli){
    if(!lstatSync(codexUsageCli).isFile())throw Error('codex-usage-cli-must-be-file');
    const mutableRoots=[...workspaceRoots,...(agentRoutes??[]).flatMap(r=>r.grant.candidateWorkspace?[r.grant.candidateWorkspace.root]:[])];
    for(const root of mutableRoots)if(inside(codexUsageCli,resolvedDestination(root)))throw Error('codex-usage-cli-must-be-outside-workspaces');
  }
  const quotaOpenAI=config.grant.provider==='openai-codex'||agentModels.some(m=>m.quota==='openai');
  const quotaAnthropic=config.grant.provider==='anthropic'?authorize:agentModels.some(m=>m.kind==='pi'&&m.quota==='claude')
    ?createMainConnection({provider:'anthropic',piCli:relative(config.piCli),model:'claude-opus-5-5'}).authorize:undefined;
  const nativeClaudeLaunches=[...new Map([...(agentRoutes??[]).filter(r=>r.kind==='claude').map(r=>({executable:r.executable,prefixArgs:r.prefixArgs??[]})),
    ...(config.grant.provider==='claude-cli'?[{executable:relative(config.claudeCliMain.executable),prefixArgs:[]}]:[])].map(launch=>[JSON.stringify(launch),launch])).values()];
  // Antigravity quota windows are read through the worker grant's agy; a host with only an agy-* agent route reads them
  // through that route's agy, so Gemini / AGY-hosted Claude routes are not skipped as quota-unconfigured.
  const agyReview=(agentRoutes??[]).find(r=>r.kind==='agy');
  const agyUsageSource=config.workerGrant?{executable:relative(config.workerGrant.executable),cwd:relative(config.workerGrant.cwd)}
    :agyReview?{executable:agyReview.executable,cwd:join(agyReview.stateDir,'usage-cwd')}:null;
  // The review route's grant cwd is never used by an agy reviewer, so the usage read runs in its own empty directory.
  const quotaOpenRouter=Boolean(config.piCli&&(config.openRouterWorker||usesOpenRouter(config)));
  const quotaScope=digest({telemetryVersion:2,openrouter:quotaOpenRouter,piCli:config.piCli?relative(config.piCli):null,...(codexUsageCli?{codexUsageCli}:{}),openai:quotaOpenAI,anthropic:!!quotaAnthropic,
    ...(nativeClaudeLaunches.length?{nativeClaudeLaunches}:{}),
    agy:agyUsageSource});
  const missing=route=>({schema:'mira-provider-usage-v1',route,state:'unconfigured',windows:[],inferenceCalls:0,admission:'observation-only'});
  const providerUsage=quotaPolicy?new ProviderUsageMonitor(join(directory,'provider-usage-'+quotaScope.slice(0,16)+'.json'),async (signal,reportOpenAI)=>{
    const [openai,anthropicRows,agy,openrouter]=await Promise.all([
      quotaOpenAI?readPiOpenAIUsage({piCli:relative(config.piCli),codexUsageCli,signal}).then(row=>{
        if(process.env.MIRA_EDGE==='1')reportOpenAI(row);
        return row;
      }):missing('pi-openai'),
      quotaAnthropic||nativeClaudeLaunches.length?Promise.all([
        ...(quotaAnthropic?[readAnthropicUsage({authorize:quotaAnthropic,signal}).then(observation=>({id:'pi',observation}))]:[]),
        ...nativeClaudeLaunches.map((launch,i)=>readClaudeCliUsage({...launch,signal}).then(observation=>({id:'native-'+i,observation})))
      ]):[],
      agyUsageSource?(!config.workerGrant&&mkdirSync(agyUsageSource.cwd,{recursive:true}),readAgyUsage({...agyUsageSource,signal})):missing('agy'),
      quotaOpenRouter?readOpenRouterUsage({authorize:signal=>readPiOpenRouterCredential(relative(config.piCli),signal),signal}):missing('openrouter')]);
    // The 'agy' route gates gemini-* models on the Gemini Models windows only; the AGY-hosted Claude/GPT pool
    // ('3p-*' buckets) is its own route, so a spent third-party window never blocks a Gemini call (owner 2026-12-12).
    const agyGemini=agy.state==='observed'?{...agy,windows:agyGeminiWindows(agy.windows)}:agy;
    return {openai,claude:anthropicRows.length?combineAnthropicUsage(anthropicRows):missing('pi-anthropic'),
      claudeCli:nativeClaudeLaunches.length?combineAnthropicUsage(anthropicRows.filter(row=>row.id.startsWith('native-'))):missing('pi-anthropic'),
      agy:agyGemini,agyThirdParty:agyThirdPartyObservation(agy),openrouter,googleAIStudio:missing('google-ai-studio')};
  },quotaPolicy,Date.now,[
    ...(quotaOpenAI?[{key:'openai',label:codexUsageCli?'Codex CLI':'Pi Codex'}]:[]),
    ...(nativeClaudeLaunches.length?[{key:'claudeCli',label:'Claude CLI'}]:[]),
    ...(quotaAnthropic?[{key:'claude',label:nativeClaudeLaunches.length?'Claude（Pi 與 CLI 合併准入）':'Pi Claude'}]:[]),
    ...(agyUsageSource?[{key:'agy',label:'Antigravity CLI（Gemini Models）'},{key:'agyThirdParty',label:'Antigravity Claude/GPT'}]:[]),
    ...(quotaOpenRouter?[{key:'openrouter',label:'OpenRouter'}]:[])]):undefined;
  // Owner reserve (2026-11-07): keep 20% of every subscription window. Subscription child routes need fresh observations.
  if(agentModels.some(m=>m.quota)&&!providerUsage)throw Error('agent-subscription-routes-require-provider-usage');
  // Hosts opt in (child-agent routes, or quotaReserve:true) so an existing host is not stopped by an unreadable usage source.
  if(config.quotaReserve!==undefined&&config.quotaReserve!==true)throw Error('invalid-quota-reserve-setting');
  if(config.quotaReserve===true&&!providerUsage)throw Error('quota-reserve-requires-provider-usage');
  // The owner sets how much of each window stays reserved (owner 2026-12-02: 「讓這個20%是可調的」); default 20.
  const reservePercent=config.quotaReservePercent===undefined?20:config.quotaReservePercent;
  if(typeof reservePercent!=='number'||!Number.isFinite(reservePercent)||reservePercent<0||reservePercent>=100)throw Error('invalid-quota-reserve-percent');
  const quotaReserve=providerUsage&&(agentRoutes||config.quotaReserve===true)?new QuotaReserveGate(providerUsage,100-reservePercent):undefined;
  if(config.quotaReservePercent!==undefined&&!quotaReserve)throw Error('quota-reserve-percent-without-quota-reserve');
  if((config.localWorker!==undefined)!==(config.localWorkerGrant!==undefined))throw Error('local-worker-profile-and-grant-required');
  const localWorker=config.localWorker?{grant:config.localWorkerGrant,connection:localMainConnection(config.localWorker)}:undefined;
  if(!models.getModel(config.grant.provider,config.mainModel??config.grant.model))throw Error('main-model-not-in-installed-catalog');
  if(config.thinking!==undefined&&!['none','minimal','low','medium','high','xhigh','max','ultra'].includes(config.thinking))throw Error('invalid-main-thinking');
  if((config.mainModel??config.grant.model)==='gpt-6.1-sol'&&['none','minimal'].includes(config.thinking))throw Error('unsupported-main-thinking');
  if(config.grant.provider==='claude-cli'&&(config.grant.model!==config.claudeCliMain?.model||(config.mainModel!==undefined&&config.mainModel!==config.claudeCliMain.model)||config.thinking!==config.claudeCliMain.effort))
    throw Error('claude-cli-main-host-profile-mismatch');
  if(config.grant.provider==='claude-cli'&&!quotaReserve)throw Error('claude-cli-main-requires-quota-reserve');
  if(config.grant.provider==='agy-cli'&&(config.grant.model!==config.agyCliMain?.model||(config.mainModel!==undefined&&config.mainModel!==config.agyCliMain.model)||config.thinking!==config.agyCliMain.effort))
    throw Error('agy-cli-main-host-profile-mismatch');
  // The Antigravity quota windows are observed through the host's agy worker configuration; Main must use that same executable.
  if(config.grant.provider==='agy-cli'&&(!quotaReserve||!config.workerGrant||relative(config.workerGrant.executable)!==relative(config.agyCliMain.executable)))
    throw Error('agy-cli-main-requires-agy-quota-observation');
  if(!['claude-cli','agy-cli'].includes(config.grant.provider)&&configIdentity&&(config.grant.model!==config.localMain.model||config.mainModel!==undefined&&config.mainModel!==config.localMain.model||
    config.thinking!==config.localMain.reasoning))throw Error('local-main-host-profile-mismatch');
  async function context(item){
    if(item.knowledge!==undefined&&(!entries.includes(item)||!item.knowledge||typeof item.knowledge!=='object'||Array.isArray(item.knowledge)||
      item.knowledge.scope!=='project'||Object.keys(item.knowledge).length!==1||!item.workspace))
      throw Error('project-knowledge-requires-project-workspace');
    const workspaceRoot=item.workspace?relative(item.workspace.root):undefined;
    const sources=item.sources??[];if(!Array.isArray(sources))throw Error('invalid-context-index');
    const skillSources=await loadSkillSources(item.skills,{piCli:config.piCli!==undefined?relative(config.piCli):undefined,baseDirectory:dirname(path),workspaceRoot});
    const value={sources:[...sources.map(source=>({...source,path:relative(source.path)})),...skillSources],
      ...(item.knowledge?{knowledge:{scope:'project'}}:{}),
      memory:item.memory?{...item.memory,file:relative(item.memory.file)}:undefined,
      workspace:item.workspace?{...item.workspace,root:workspaceRoot,
        checks:item.workspace.checks.map(profile=>({...profile,executable:relative(profile.executable)})),
        ...(item.workspace.writeHooks?{writeHooks:item.workspace.writeHooks.map(hook=>{
          if(!hook||typeof hook!=='object'||Array.isArray(hook)||typeof hook.executable!=='string'||(hook.args!==undefined&&!Array.isArray(hook.args)))throw Error('invalid-write-hook');
          const executable=relative(hook.executable);
          const rawHookArgs=hook.args??[];
          const hookArgs=rawHookArgs.map(arg=>{
            if(typeof arg!=='string')return arg;
            const eq=arg.startsWith('-')?arg.indexOf('='):-1;
            const val=arg.startsWith('-')?(eq>=0?arg.slice(eq+1):''):arg;
            if(!val||(!/[\\/]/.test(val)&&!existsSync(resolve(dirname(path),val))))return arg;
            const candidate=resolve(dirname(path),val);
            const canonical=resolvedDestination(candidate);
            for(const root of workspaceRoots){
              const realRoot=realpathSync(root);
              if(inside(candidate,realRoot)||inside(canonical,realRoot))throw Error('write-hook-arg-must-be-outside-workspace');
            }
            return eq>=0?arg.slice(0,eq+1)+canonical:canonical;
          });
          const canonicalExec=resolvedDestination(executable);
          for(const root of workspaceRoots){
            const realRoot=realpathSync(root);
            if(inside(executable,realRoot)||inside(canonicalExec,realRoot))throw Error('write-hook-executable-must-be-outside-workspace');
          }
          return {...hook,executable:canonicalExec,args:hookArgs};
        })}:{})}:undefined};
    for(const root of workspaceRoots){
      if(value.memory)assertMemoryLocation(value.memory.file,root);
      for(const source of skillSources)if(inside(source.path,realpathSync(root)))throw Error('skill-file-must-be-outside-workspace');
    }
    return value;
  }
  const mcpServers=config.mcpServers===undefined?undefined:validateMcpServers(config.mcpServers.map(srv=>{
    if(!srv||typeof srv!=='object'||Array.isArray(srv)||typeof srv.command!=='string')throw Error('invalid-mcp-server-config');
    const rawCommand=relative(srv.command);
    const command=resolvedDestination(rawCommand);
    const rawArgs=Array.isArray(srv.args)?srv.args:[];
    for(const root of workspaceRoots){
      const realRoot=realpathSync(root);
      if(inside(rawCommand,realRoot)||inside(command,realRoot))throw Error('mcp-command-must-be-outside-workspace');
    }
    const args=rawArgs.map(arg=>{
      if(typeof arg!=='string')return arg;
      const eq=arg.startsWith('-')?arg.indexOf('='):-1;
      const val=arg.startsWith('-')?(eq>=0?arg.slice(eq+1):''):arg;
      if(!val||(!/[\\/]/.test(val)&&!existsSync(resolve(dirname(path),val))))return arg;
      const candidate=resolve(dirname(path),val);
      const canonical=resolvedDestination(candidate);
      for(const root of workspaceRoots){
        const realRoot=realpathSync(root);
        if(inside(candidate,realRoot)||inside(canonical,realRoot))throw Error('mcp-arg-must-be-outside-workspace');
      }
      return eq>=0?arg.slice(0,eq+1)+canonical:canonical;
    });
    return {...srv,command,args};
  }));
  let hostMcpServers=mcpServers??[];
  if(imageFetch){
    if(!config.workspace?.root)throw Error('image-fetch-requires-workspace');
    const realWorkspaceRoot=realpathSync(resolve(dirname(path),config.workspace.root));
    const writableRoots=config.workspace.filePolicy?.writableRoots;
    if(Array.isArray(writableRoots)&&writableRoots.length&&!writableRoots.some(r=>r==='.'||imageFetch.outputDir===r||imageFetch.outputDir.startsWith(r+'/')))
      throw Error('image-fetch-output-dir-not-writable');
    if(hostMcpServers.some(srv=>srv.id==='image_fetch'))throw Error('invalid-mcp-server-config');
    hostMcpServers=validateMcpServers([...hostMcpServers,{
      id:'image_fetch',
      command:process.execPath,
      args:[
        '--experimental-strip-types',
        fileURLToPath(new URL('../../../scripts/image-fetch-mcp.mjs',import.meta.url)),
        '--workspace-root',realWorkspaceRoot,
        '--output-dir',imageFetch.outputDir,
        '--max-bytes',String(imageFetch.maxBytes),
        '--timeout-ms',String(imageFetch.timeoutMs),
        ...imageFetch.allowedDomains.flatMap(d=>['--allow-domain',d]),
      ],
      timeoutMs:Math.min(120000,imageFetch.timeoutMs+5000),
      description:'Download allowlisted public images into the workspace image directory.',
      readOnly:false,
    }]);
  }
  const options={directory,workId:config.workId,grant:config.grant,models,authorize,thinking:config.thinking,permissions,
    ...(webTools?{webTools}:{}),
    ...(imageFetch?{imageFetch}:{}),
    ...(hostMcpServers.length?{mcpServers:hostMcpServers}:{}),
    ...(configIdentity?{connectionProfile:configIdentity}:{}),
    ...(config.localMain?.requestTimeoutMs!==undefined?{localRequestTimeoutMs:config.localMain.requestTimeoutMs}:{}),
    ...(config.localMain?.toolProtocol?{mainToolProtocol:config.localMain.toolProtocol}:{}),
    ...(localContextCounter?{localContextCounter}:{}),
    ...(config.mainProgressFeedback!==undefined?{mainProgressFeedback:config.mainProgressFeedback}:{}),
    ...(config.localCapacityRecovery!==undefined?{localCapacityRecovery:config.localCapacityRecovery}:{}),
    ...(localWorker?{localWorker,approveLocalWorker:()=>config.workerDataScope==='official-task-context'}:{}),
    ...(disabledProviders?{disabledProviders}:{}),
    ...(providerUsage?{providerUsage}:{}),
    ...(quotaReserve?{quotaReserve}:{}),
    ...(agentRoutes?{agentRoutes,approveAgent:(route,attempt)=>config.workerDataScope==='official-task-context'&&
      agentRoutes.some(r=>r.route===route&&Object.hasOwn(r.grant.models,attempt?.model??''))&&
      agentModelProviderAllowed(disabledProviders,agentRoutes.find(r=>r.route===route).kind,attempt.model)}:{}),
    ...(reviewPolicy?{reviewPolicy}:{}),
    ...(privacyRules?{privacyRules}:{}),
    ...(config.mainModel!==undefined?{mainModel:config.mainModel}:{}),
    ...await context(config),
    workerGrant:config.workerGrant?{...config.workerGrant,cwd:relative(config.workerGrant.cwd),executable:relative(config.workerGrant.executable)}:undefined,
    maxConcurrentWorkers:config.maxConcurrentWorkers,
    // One ledger file and cap for every OpenRouter use: Main on OpenRouter (shown in resources) and drafting children
    // granted openrouter/ models (each child turn holds openRouterAgentAllowanceUsd, default USD 1).
    openRouterBudget:usesOpenRouter(config)?{...(config.openRouterBudget??{}),monthlyLimitMicros:openRouterLimitMicros(config),
      ...(routedAgents(config)?{agentAllowanceMicros:Math.round((config.openRouterAgentAllowanceUsd??1)*1_000_000),piCli:relative(config.piCli)}:{})}
      :config.openRouterBudget,
    ...(config.openRouterWorker?{openRouterWorker:{...(config.openRouterWorker.egress?.mode==='approved-source-context'?{
      sourceEgress:validateApprovedSourcePolicy(config.openRouterWorker.egress)}:{}),...createOpenRouterHostWorker({...config.openRouterWorker,
      ...(config.openRouterWorker.availabilityFile?{availabilityFile:relative(config.openRouterWorker.availabilityFile)}:{})},{
      piCli:relative(config.piCli),workspaceRoots,approvePacket:packet=>minimizedWorkerPacket(config.openRouterWorker.egress,packet)}),
      hostPolicy:{billing:config.openRouterWorker.billing,egress:config.openRouterWorker.egress,
        ...(config.openRouterWorker.availabilityFile?{availabilityFile:relative(config.openRouterWorker.availabilityFile)}:{})}}}:{}),
    approveWorker:attempt=>config.workerDataScope==='official-task-context'&&agyModelAllowed(disabledProviders,attempt?.model??'')};
  const projects=new Map();
  for(const entry of entries){const scope=await context(entry),provisional=entry.documents?documentFactory():undefined;
    projects.set(entry.id,{id:entry.id,title:entry.title,profileHash:PROJECT_PROFILE_HASH,scope,...(provisional?{documents:provisional}:{})});}
  if(documentEntries.length)Object.assign(inputFileIntake,{documentPolicy:structuredClone(config.documentInput),
    documentProjects:[...projects.values()].filter(p=>p.documents).map(({id,profileHash})=>({id,profileHash}))});
  const resolveProject=project=>{
    if(project===undefined)return {...options};
    const entry=project&&projects.get(project.id);
    if(!entry)throw Error('conversation-project-not-configured');
    // A conversation keeps the project label it was stored with; it is matched by id, so a changed project profile never refuses it.
    // A project without its own memory uses Mira's memory (2026-12-02: project conversations had none, so the memory page
    // and Mira disagreed between conversations — 「Mira 記得的事 沒有同步」).
    const scope=structuredClone(entry.scope);
    return {...options,...scope,memory:scope.memory??options.memory,...(entry.documents?{documents:entry.documents}:{}),project:{id:entry.id,profileHash:project.profileHash}};
  };
  return {options,permissions,workspaceRoots,resolveProject,...(inputFileIntake?{inputFileIntake}:{}),projects:[...projects.values()].map(({id,title,profileHash})=>({id,title,profileHash})),recoveryPath};
}

const AGENT_ROUTE_KEYS=['route','kind','executable','prefixArgs','stateDir','grant','loopChecks','maxRepairs','reviewer','endpoint'];
const AGENT_ROUTE_NAMES=['pi-agent','claude-agent','pi-review','claude-review','agy-review','agy-claude-review','local-review','pi-discuss','claude-discuss','agy-discuss','agy-claude-discuss'];
const REVIEW_VENDORS=['anthropic','openai','google','local'];
function parseReviewPolicy(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['allPublications','order'].includes(k))||
    typeof value.allPublications!=='boolean')throw Error('invalid-review-policy');
  // Owner 2026-11-20: Claude, OpenAI, Gemini; the local model reviews only as the last-resort same-vendor reviewer unless listed.
  const order=value.order===undefined?['anthropic','openai','google']:value.order;
  if(!Array.isArray(order)||!order.length||order.some(v=>!REVIEW_VENDORS.includes(v))||new Set(order).size!==order.length)throw Error('invalid-review-policy');
  return {allPublications:value.allPublications,order:[...order]};
}
function parseLocalReviewEndpoint(value,relative){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2||typeof value.baseUrl!=='string'||
    typeof value.apiKeyFile!=='string'||!Object.keys(value).every(k=>['baseUrl','apiKeyFile'].includes(k)))throw Error('invalid-local-review-endpoint');
  // Same rule as the route itself: literal loopback IP, explicit port, /v1 (localhost is refused).
  try{return validateLocalReviewEndpoint({baseUrl:value.baseUrl,apiKeyFile:relative(value.apiKeyFile)});}catch{throw Error('invalid-local-review-endpoint');}
}
function agentModelProviderAllowed(disabled,kind,model){
  const id=splitModel(model).model;
  if(kind==='claude')return providerAllowed(disabled,'anthropic');
  if(kind==='agy')return agyModelAllowed(disabled,id)&&providerAllowed(disabled,'google')&&(!id.startsWith('claude-')||providerAllowed(disabled,'anthropic'));
  if(kind==='local')return providerAllowed(disabled,'local');
  const provider=id.split('/')[0];
  if(provider!=='openrouter')return providerAllowed(disabled,provider);
  const modelId=id.slice('openrouter/'.length);return routerModelAllowed(disabled,{modelId,upstream:modelId.split('/')[0]});
}
/** Child-agent routes: host paths resolve against the host file; candidate copies and state stay outside every workspace. */
function parseAgentRoutes(value,relative,workspaceRoots){
  // One route per name at most (duplicates are refused below), so the cap is the number of route names.
  if(!Array.isArray(value)||!value.length||value.length>AGENT_ROUTE_NAMES.length)throw Error('invalid-agent-routes');
  const seen=new Set();
  return value.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(k=>!AGENT_ROUTE_KEYS.includes(k)))throw Error('invalid-agent-route');
    if(!AGENT_ROUTE_NAMES.includes(item.route)||seen.has(item.route))throw Error('invalid-agent-route-name');
    seen.add(item.route);
    const kind=item.route.startsWith('pi-')?'pi':item.route.startsWith('claude-')?'claude':item.route.startsWith('agy-')?'agy':'local';
    if(item.route==='local-review'&&item.endpoint===undefined)throw Error('local-review-endpoint-required');
    if(item.route!=='local-review'&&item.endpoint!==undefined)throw Error('agent-route-endpoint-not-allowed');
    const endpoint=item.route==='local-review'?parseLocalReviewEndpoint(item.endpoint,relative):undefined;
    if(item.kind!==undefined&&item.kind!==kind)throw Error('agent-route-kind-mismatch');
    if(item.prefixArgs!==undefined&&(!Array.isArray(item.prefixArgs)||item.prefixArgs.some(a=>typeof a!=='string')))throw Error('invalid-agent-prefix-args');
    const grant=item.grant;
    if(!grant||typeof grant!=='object'||Array.isArray(grant)||!grant.models||typeof grant.models!=='object'||
      Array.isArray(grant.models)||Object.values(grant.models).some(pool=>typeof pool!=='string'||!pool.trim()))throw Error('invalid-agent-grant');
    if(!isOneShotRoute(item.route)&&!grant.candidateWorkspace)throw Error('agent-route-requires-candidate-workspace');
    const resolved={...item,kind,...(endpoint?{endpoint}:{}),executable:relative(item.executable),stateDir:relative(item.stateDir),
      ...(item.prefixArgs?{prefixArgs:item.prefixArgs.map(a=>/[\/]/.test(a)&&!a.startsWith('-')?relative(a):a)}:{}),
      grant:{...grant,cwd:relative(grant.cwd),...(grant.candidateWorkspace?{candidateWorkspace:{...grant.candidateWorkspace,root:relative(grant.candidateWorkspace.root)}}:{})}};
    for(const root of workspaceRoots){
      const real=realpathSync(root);
      if(inside(resolvedDestination(resolved.stateDir),real))throw Error('agent-state-must-be-outside-workspace');
      if(resolved.grant.candidateWorkspace&&inside(resolvedDestination(resolved.grant.candidateWorkspace.root),real))throw Error('agent-candidate-root-must-be-outside-workspace');
      // Workspace files reach reviewers and the web; a key stored there would leak with them.
      if(endpoint&&inside(resolvedDestination(endpoint.apiKeyFile),real))throw Error('local-review-key-must-be-outside-workspace');
    }
    return resolved;
  });
}
