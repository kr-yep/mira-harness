import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,unlinkSync,chmodSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import type {MainService} from '../main/main-service.ts';
import {WORKER_PROGRESS_TOOLS} from '../delegation/worker-progress.ts';
import {validateImageRefs} from '../knowledge/pasted-images.ts';
import {liveStreamHub} from './live-stream.ts';
import {hostApprovalGate,type ApprovalDecision,type ApprovalGate} from './approval-gate.ts';
import {isPermissionMode,type PermissionMode} from './permission-policy.ts';

type Options={service:MainService;workId:string;conversationId:string;accessCode:string;accessMode?:'paired'|'private-network';port?:number;conversations?:boolean;externalOrigin?:string;localSessionFile?:string;
  allowLocalOrigin?:boolean;
  defaultPermissionMode?:PermissionMode;
  approvalGate?:ApprovalGate;
  powerStatus?:()=>{mode:string;state:string};
  /** The owner's quota reserve, drawn as a line on the quota bars. */
  reservePercent?:number;
  setReservePercent?:(percent:number)=>Promise<number>|number;
  mainRoutes?:{status():Promise<unknown[]>;change(route:string,choice?:{model:string;effort:string}):Promise<unknown>;last():unknown}};
type Session={csrf:string;expires:number;origin:string};
class HttpError extends Error {status:number;constructor(status:number,message:string){super(message);this.status=status;}}
const hash=(value:string)=>createHash('sha256').update(value).digest();
const key=()=>randomBytes(32).toString('base64url');
const json=(res:ServerResponse,status:number,value:unknown)=>{
  if(res.destroyed||res.writableEnded)return;
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));
};
async function body(req:IncomingMessage,maxBytes=73728):Promise<Record<string,unknown>>{
  if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new HttpError(415,'json-required');
  let size=0;const chunks:Buffer[]=[];
  const declared=req.headers['content-length'];if(declared&&Number(declared)>maxBytes)throw new HttpError(413,'input-too-large');
  // IncomingMessage retains each Buffer's bytes; this request has no mutating chunk consumer.
  for await(const chunk of req){size+=Buffer.byteLength(chunk);if(size>maxBytes)throw new HttpError(413,'input-too-large');chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk));}
  try{const value:unknown=JSON.parse(Buffer.concat(chunks).toString());
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error();return value as Record<string,unknown>;
  }catch{throw new HttpError(400,'invalid-json');}
}
function integer(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1)throw new HttpError(400,'invalid-revision');return value;
}
function memoryOffset(value:string|null):number{
  if(value===null)return 0;
  if(!/^\d{1,15}$/.test(value)||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'invalid-memory-query');return Number(value);
}

// Explicit machine-code allowlist: never send arbitrary provider errors, stdout, or transport receipts.
const workerReasons=new Map([
  ['quota-exhausted','quota-exhausted'],['rate-limited','rate-limited'],['timeout','timeout'],['aborted','aborted'],
  ['spawn-failed','host-process-unavailable'],['invalid-input','invalid-input'],['pi-subscription-unavailable','subscription-unavailable'],
  ['pi-transport-unconfirmed','transport-unconfirmed'],['transport-failed','transport-unconfirmed'],
  ['pi-response-unconfirmed','response-unconfirmed'],['incomplete-result','response-unconfirmed'],
  ['invalid-ndjson','response-unconfirmed'],['cli-diagnostic-failure','response-unconfirmed'],
  ['model-mismatch','response-unconfirmed'],['continuation-not-advanced','response-unconfirmed'],
  ['process-error','transport-unconfirmed'],['stdin-failed','transport-unconfirmed'],['output-limit','output-limit'],
]);
function callCategory(state:string){
  if(state==='not-started')return 'not-sent';
  if(['pending','unconfirmed','running'].includes(state))return 'result-unknown';
  if(['quota-exhausted','rate-limited'].includes(state))return state;
  if(state.startsWith('reconciled-'))return 'host-reconciled';
  return state==='completed'?'completed':'unknown';
}
function workerIdentity(w:Record<string,unknown>,currentRevision:number){
  const text=(v:unknown):string|null=>typeof v==='string'&&v.trim()?v:null;
  const route=['agy','pi','local-openai','openrouter','pi-agent','pi-review','claude-agent','claude-review','agy-claude-review',
    'agy-claude-discuss','agy-discuss','local-review','pi-discuss','claude-discuss'].includes(String(w.route))?w.route:
    w.pool==='local-openai'?'local-openai':w.pool==='openrouter'?'openrouter':String(w.id).startsWith('pi-')?'pi':'agy';
  const revision=typeof w.revision==='number'&&Number.isSafeInteger(w.revision)&&w.revision>0?w.revision:null;
  return {route,requestedModel:text(w.requestedModel),reportedModel:text(w.reportedModel),role:text(w.role),thinking:text(w.thinking),revision,
    historical:revision===null?null:revision!==currentRevision};
}
function workerProgress(value:unknown){
  if(!value||typeof value!=='object')return undefined;
  const progress=value as Record<string,unknown>;
  const counts=(input:unknown,allowed:string[])=>{
    if(!input||typeof input!=='object')return {};
    const record=input as Record<string,unknown>;return Object.fromEntries(allowed.flatMap(key=>
      Number.isSafeInteger(record[key])&&Number(record[key])>=0?[[key,record[key]]]:[]));};
  const nonnegative=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
  const timing=progress.timing&&typeof progress.timing==='object'?progress.timing as Record<string,unknown>:undefined;
  const selectedTiming=timing?Object.fromEntries(['startedAt','finishedAt','timeoutMs','maximumTimeoutMs','deadlineAt','remainingMs'].flatMap(key=>
    nonnegative(timing[key])?[[key,timing[key]]]:timing[key]===null?[[key,null]]:[])):undefined;
  return {cursor:Number.isSafeInteger(progress.cursor)&&Number(progress.cursor)>=0?progress.cursor:0,
    ...(selectedTiming?{timing:selectedTiming}:{}),
    ...(progress.toolSteps?{toolSteps:counts(progress.toolSteps,['completed','failed','running'])}:{}),
    ...(nonnegative(progress.completedEdits)?{completedEdits:progress.completedEdits}:{}),
    ...(nonnegative(progress.lastObservedAt)||progress.lastObservedAt===null?{lastObservedAt:progress.lastObservedAt}:{}),
    ...(nonnegative(progress.quietMs)||progress.quietMs===null?{quietMs:progress.quietMs}:{}),
    ...(typeof progress.lastTool==='string'&&WORKER_PROGRESS_TOOLS.has(progress.lastTool)?{lastTool:progress.lastTool}:{}),
    eventCounts:counts(progress.eventCounts,['init','result','tool','tool_use','tool_result','assistant','message','send','ack','usage-observation','late-transport-fault','mailbox-blocked','other']),
    mailbox:counts(progress.mailbox,['queued','delivered','cancelled'])};
}
function stoppedView(value:unknown,held:boolean){
  if(!value||typeof value!=='object')return undefined;
  const receipt=(value as {recovery?:{reason?:unknown;safeToContinue?:unknown}}).recovery??{};
  const reason=['not-sent','not-delivered','reconciliation-required'].includes(String(receipt.reason))?String(receipt.reason):'unknown';
  // Only an explicit host safety decision can recommend a follow-up. A missing reason is not proof of safety.
  return {reason,nextAction:!held&&reason!=='unknown'&&reason!=='reconciliation-required'&&receipt.safeToContinue===true?'follow-up':'host-review'};
}

function contextStatusView(projection:unknown){
  const record=(value:unknown)=>value!==null&&typeof value==='object'?value as Record<string,unknown>:undefined;
  const positive=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:undefined;
  const count=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:0;
  const stats=record(record(projection)?.stats);
  const capacity=record(stats?.capacity),pressure=record(stats?.pressure);
  const inputTokens=positive(pressure?.selectedInputTokens??capacity?.inputTokens);
  const hardInputCap=positive(capacity?.hardInputCap),contextWindow=positive(capacity?.contextWindow);
  const archivedOutputs=count(stats?.archivedOutputs),omittedTurns=count(pressure?.omittedTurns);
  if(!capacity&&archivedOutputs===0)return undefined;
  const percent=inputTokens!==undefined&&hardInputCap!==undefined
    ?Math.max(0,Math.round((inputTokens/hardInputCap)*100)):undefined;
  const compact=archivedOutputs>0||((inputTokens!==undefined||hardInputCap!==undefined)&&
    (pressure?.selectedProjection==='recent3'||pressure?.selectedProjection==='recent1'||
      pressure?.selectedProjection==='active-turn-compacted'||capacity?.state==='above-target'));
  const level=capacity?.state==='blocked'||(percent!==undefined&&percent>=95)?'full'
    :omittedTurns>0||(percent!==undefined&&percent>=75)?'high'
    :compact?'compact':percent!==undefined?'ok':undefined;
  if(level)return {level,inputTokens,hardInputCap,contextWindow,percent,archivedOutputs,omittedTurns};
}

export function validateExternalOrigin(value:string):string{
  try{const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.origin!==value)throw Error();
    return url.origin;
  }catch{throw Error('external-origin-must-be-canonical-https');}
}

/** One owner endpoint behind an optional host-configured HTTPS proxy. Never trust forwarded/identity headers.
 * HTTP connection lifetime never owns a Main run. SSE is a replayable view over durable inbox events.
 */
export async function serveMainWeb(options:Options){
  const {defaultPermissionMode='default'}=options;
  if(!isPermissionMode(defaultPermissionMode))throw Error('invalid-host-permissions');
  const accessMode=options.accessMode??'paired';
  if(!['paired','private-network'].includes(accessMode))throw Error('invalid-web-access-mode');
  if(!/^[A-Za-z0-9_-]{43,128}$/.test(options.accessCode))throw Error('strong-web-access-code-required');
  if(options.port!==undefined&&(!Number.isInteger(options.port)||options.port<0||options.port>65535))throw Error('invalid-web-port');
  const externalOrigin=options.externalOrigin===undefined?undefined:validateExternalOrigin(options.externalOrigin);
  const cookieNameFor=(reqOrigin:string)=>reqOrigin===externalOrigin?'__Host-mira_session':'mira_session';
  const cookieFor=(reqOrigin:string,value:string,age:number)=>`${cookieNameFor(reqOrigin)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${reqOrigin===externalOrigin?'; Secure':''}`;
  const {service}=options,accessHash=hash(options.accessCode);
  const sessionFile=externalOrigin||!options.localSessionFile?undefined:resolve(options.localSessionFile);
  const sessionSeconds=sessionFile?30*86400:86400;
  function validateSessionFile(){
    if(!sessionFile)return false;
    const parent=dirname(sessionFile),canonical=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
    try{
      if(canonical(realpathSync(parent))!==canonical(parent))throw Error();
      let info;try{info=lstatSync(sessionFile);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
      if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>65536)throw Error();
      return true;
    }catch{throw Error('unsafe-local-session-file');}
  }
  validateSessionFile();
  if(options.conversations)service.inbox.registerConversation(options.conversationId,options.workId);
  const assets=new Map<string,{type:string;body:Buffer;cache?:string}>([
    ['/',{type:'text/html; charset=utf-8',body:Buffer.from(readFileSync(new URL('../../../web/index.html',import.meta.url),'utf8').replace('data-access-mode="paired"',`data-access-mode="${accessMode}"`))}],
    ['/app.js',{type:'text/javascript; charset=utf-8',body:readFileSync(new URL('../../../web/app.js',import.meta.url))}],
    ['/markdown.js',{type:'text/javascript; charset=utf-8',body:readFileSync(new URL('../../../web/markdown.js',import.meta.url))}],
    ['/input-files.js',{type:'text/javascript; charset=utf-8',body:readFileSync(new URL('../../../web/input-files.js',import.meta.url))}],
    ['/marked.js',{type:'text/javascript; charset=utf-8',body:readFileSync(new URL(import.meta.resolve('marked')))}],
    ['/style.css',{type:'text/css; charset=utf-8',body:readFileSync(new URL('../../../web/style.css',import.meta.url))}],
    ['/logo.png',{type:'image/png',body:readFileSync(new URL('../../../web/logo.png',import.meta.url))}],
    // Font files carry their version in the name, so the browser may keep them; a new font gets a new name.
    ...['400','700'].flatMap(weight=>['common','rare'].map(part=>`/fonts/wenkai-tc-${weight}-${part}-v1530.woff2`))
      .map(path=>[path,{type:'font/woff2',cache:'public, max-age=31536000, immutable',body:readFileSync(new URL('../../../web'+path,import.meta.url))}] as [string,{type:string;body:Buffer;cache:string}]),
  ]);
  const sessions=new Map<string,Session>(),streams=new Map<ServerResponse,{session:string;dispose:()=>void}>();
  const tickets=new Map<string,number>();
  let origin='',localOrigin='',closing=false,failures=0,windowStart=Date.now();
  function persistSessions(){
    if(!sessionFile)return;
    validateSessionFile();
    const temp=`${sessionFile}.${key()}.tmp`;
    try{
      writeFileSync(temp,JSON.stringify({version:1,origin,accessHash:accessHash.toString('hex'),
        sessions:[...sessions].map(([id,{csrf,expires}])=>[id,{csrf,expires}])}),{mode:0o600,flag:'wx'});
      chmodSync(temp,0o600);renameSync(temp,sessionFile);
    }finally{try{unlinkSync(temp);}catch{}}
  }
  function restoreSessions(){
    if(!sessionFile)return;
    if(!validateSessionFile())return;
    try{
      const saved=JSON.parse(readFileSync(sessionFile,'utf8'));
      if(saved.version!==1||saved.origin!==origin||saved.accessHash!==accessHash.toString('hex')||!Array.isArray(saved.sessions)||saved.sessions.length>32)return;
      const restored=new Map<string,Session>();
      for(const row of saved.sessions){
        if(!Array.isArray(row)||row.length!==2||typeof row[0]!=='string'||!/^[a-f0-9]{64}$/.test(row[0])||restored.has(row[0]))return;
        const value=row[1];
        if(!value||typeof value.csrf!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value.csrf)||!Number.isSafeInteger(value.expires)||value.expires>Date.now()+sessionSeconds*1000)return;
        if(value.expires>Date.now())restored.set(row[0],{csrf:value.csrf,expires:value.expires,origin});
      }
      for(const [id,value] of restored)sessions.set(id,value);
    }catch{ /* Missing or malformed state never authenticates a browser. */ }
  }
  function sessionFor(req:IncomingMessage,reqOrigin:string){
    const cookieName=cookieNameFor(reqOrigin);
    const value=req.headers.cookie?.split(';').map(item=>item.trim()).find(item=>item.startsWith(cookieName+'='))?.slice(cookieName.length+1);
    const id=value?hash(value).toString('hex'):'',session=sessions.get(id);
    const expired=session&&session.expires<=Date.now();
    if(!session||expired||session.origin!==reqOrigin){if(expired)endSession(id);throw new HttpError(401,'login-required');}
    return {id,session};
  }
  function endSession(id:string){
    sessions.delete(id);
    try{persistSessions();}finally{for(const [res,item] of streams)if(item.session===id){item.dispose();res.end();}}
  }
  function createSession(res:ServerResponse,reqOrigin:string){
    const token=key(),id=hash(token).toString('hex'),session={csrf:key(),expires:Date.now()+sessionSeconds*1000,origin:reqOrigin};
    for(const [old,value] of sessions)if(value.expires<=Date.now())endSession(old);
    if(sessions.size>=32)endSession(sessions.keys().next().value!);
    sessions.set(id,session);
    try{persistSessions();}catch(error){sessions.delete(id);throw error;}
    res.setHeader('Set-Cookie',cookieFor(reqOrigin,token,sessionSeconds));json(res,200,{csrf:session.csrf});
  }
  async function checkAccessCode(req:IncomingMessage){
    if(Date.now()-windowStart>60000){failures=0;windowStart=Date.now();}
    if(failures>=10)throw new HttpError(429,'login-rate-limited');
    const input=await body(req);
    if(typeof input.code!=='string'||input.code.length>128||!timingSafeEqual(hash(input.code),accessHash)){
      failures++;throw new HttpError(401,'invalid-access-code');
    }
  }
  let currentReserve=options.reservePercent;
  const approvalGate=options.approvalGate??hostApprovalGate;
  async function state(workId:string,conversationId:string){
    const status=await service.status(workId);
    const contextStatus=contextStatusView(status.main.contextProjection);
    const {agents,...directWorkers}=status.main.resources.workers;
    const workerRoutes=[...Object.values(directWorkers),...Object.values(agents??{})];
    const held=status.main.calls.some(call=>['pending','unconfirmed'].includes(call.state))||
      workerRoutes.some(route=>route&&Object.values(route.pools).some(pool=>pool.needsReconciliation||pool.quotaExhausted||pool.rateLimited))||
      status.main.workers.some(worker=>['running','pending','unconfirmed','quota-exhausted','rate-limited'].includes(worker.state));
    return {workId,conversationId,...(options.conversations?{title:service.inbox.conversation(conversationId).title,sourceCursor:service.inbox.sourceCursor(),
      project:service.projectForWork(workId),projectsEnabled:service.projects().items.length>0}:{}),revision:status.main.binding.revision,paused:status.paused,
      ...(contextStatus?{contextStatus}:{}),
      inputs:await service.inputs(workId,100),routes:await service.routesView(workId),inputFiles:service.files(conversationId),running:status.running.length,liveSteps:liveStreamHub.stepsFor(workId),liveDispatches:liveStreamHub.dispatchesFor(workId),pendingApprovals:approvalGate.pendingFor(workId),power:options.powerStatus?.(),...(currentReserve!==undefined?{reservePercent:currentReserve}:{}),...(options.setReservePercent?{reserveEditable:true}:{}),...(options.mainRoutes?{mainRoutesEnabled:true}:{}),localModel:service.localModelState,reminders:await service.memoryReminders(workId),diary:await service.latestDiary(workId),
      ...(status.main.routedContext?{routedContext:{...status.main.routedContext,
        turns:status.main.routedContext.turns.map(turn=>({...turn,sourceConversationId:service.inbox.conversationForWork(turn.sourceWorkId??status.main.routedContext!.source.workId).id})),
        sourceConversationId:service.inbox.conversationForWork(status.main.routedContext.source.workId).id}}:{}),
      calls:status.main.calls.map(call=>({state:call.state})),
      recoveryCalls:status.main.recoveryCalls.map(call=>({id:call.id,state:call.state,category:callCategory(call.state)})),resources:status.main.resources,
      ...(status.main.active?{active:{requestId:status.main.active.requestId,finished:status.main.active.finished,
        ...(status.main.active.stopped?{stopped:stoppedView(status.main.active.stopped,held)}:{})}}:{}),
      workers:status.main.workers.map(worker=>({id:worker.id,state:worker.state,pool:worker.pool,category:callCategory(worker.state),...workerIdentity(worker,status.main.binding.revision),
        ...('progress' in worker?{progress:workerProgress(worker.progress)}:{}),
        ...('reason' in worker?{reason:workerReasons.get(String(worker.reason))??'unknown'}:{})})),
      poolRecoveryWorkers:(status.main.poolRecoveryWorkers??[]).map(worker=>({id:worker.id,state:worker.state,pool:worker.pool,
        category:'result-unknown' as const,crossConversation:worker.crossConversation,
        ...(worker.reason?{reason:workerReasons.get(String(worker.reason))??'unknown'}:{})})),
      reviews:(status.main.reviews??[]).map(r=>({state:r.state,at:r.at,drafter:r.drafter,drafterFamilies:r.drafterFamilies,route:r.route,model:r.model,
        reviewerFamily:r.reviewerFamily,sameFamily:r.sameFamily,skipped:r.skipped.map(s=>({family:s.family,route:s.route,reason:s.reason})),reason:r.reason})),
      permissionAudit:(status.main.permissionAudit??[]).slice(-20).map(e=>({at:e.at,tool:e.tool,tier:e.tier,
        decision:e.decision,mode:e.mode,target:e.target,outcome:e.outcome,reason:e.reason,...(e.cwd?{cwd:e.cwd}:{})})),
      // Local owner view of discussions: full answers, revealed vendors only after Main's selection (latest 10).
      discussions:(status.main.discussions??[]).slice(-10).map(d=>({id:d.id,question:d.question,reason:d.reason,createdAt:d.createdAt,
        round1:d.round1.map((e,i)=>({label:d.labels1[i]||null,...('answer' in e?{answer:e.answer}:{missing:e.unavailable}),...(d.selected?{vendor:e.family,model:e.model}:{})})),
        ...(d.critique?{critique:{conflicts:d.critique.conflicts,entries:d.critique.entries.map((e,i)=>({label:d.critique!.labels[i]||null,
          ...('answer' in e?{answer:e.answer,changed:e.changed??null}:{missing:e.unavailable}),...(d.selected?{vendor:e.family,model:e.model}:{})}))}}:{}),
        selected:d.selected?{label:d.selected.label,round:d.selected.round,reason:d.selected.reason,vendor:d.selected.family,model:d.selected.model}:null})),
      continuity:status.main.continuity};
  }
  /** The page groups and labels conversations by when they began, and leaves unused ones out of the list. */
  function withStarts<T extends {items:Array<{id:string}>}>(page:T):T{
    const ids=page.items.map(chat=>chat.id),starts=service.inbox.conversationStarts(ids),blank=service.inbox.blankConversations(ids);
    return {...page,items:page.items.map(chat=>({...chat,...(starts.has(chat.id)?{startedAt:starts.get(chat.id)}:{}),...(blank.has(chat.id)?{blank:true}:{})}))};
  }
  function resolveRequestOrigin(req:IncomingMessage):string{
    const host=req.headers.host,primaryHost=new URL(origin).host;
    if(host!==primaryHost&&host!==new URL(localOrigin).host)throw new HttpError(403,'host-not-allowed');
    if(!externalOrigin||!options.allowLocalOrigin)return origin;
    // HTTPS proxies may rewrite Host to loopback while retaining the browser Origin.
    return host===primaryHost||req.headers.origin===externalOrigin?externalOrigin:localOrigin;
  }
  async function handle(req:IncomingMessage,res:ServerResponse){
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if(closing)throw new HttpError(503,'host-stopping');
    const reqOrigin=resolveRequestOrigin(req);
    const url=new URL(req.url??'/',reqOrigin),method=req.method??'';
    if(url.origin!==reqOrigin)throw new HttpError(403,'origin-not-allowed');
    // A link from another site/app may navigate to the public, static shell. This
    // grants no session or state; cross-site fetches, frames and every API stay denied.
    const landingNavigation=method==='GET'&&url.pathname==='/'&&
      req.headers['sec-fetch-mode']==='navigate'&&req.headers['sec-fetch-dest']==='document';
    if(!landingNavigation&&(req.headers['sec-fetch-site']==='cross-site'||(req.headers.origin&&req.headers.origin!==reqOrigin)))
      throw new HttpError(403,'origin-not-allowed');
    if(method==='GET'&&assets.has(url.pathname)){
      const asset=assets.get(url.pathname)!;res.writeHead(200,{'Content-Type':asset.type,...(asset.cache?{'Cache-Control':asset.cache}:{})});res.end(asset.body);return;
    }
    if(!url.pathname.startsWith('/api/'))throw new HttpError(404,'not-found');
    if(method!=='GET'&&method!=='POST')throw new HttpError(405,'method-not-allowed');
    if(method==='POST'&&req.headers.origin!==reqOrigin)throw new HttpError(403,'origin-required');
    if(method==='POST'&&(url.pathname==='/api/local-launch'||url.pathname==='/api/local-login')){
      if(externalOrigin&&!(options.allowLocalOrigin&&reqOrigin===localOrigin))throw new HttpError(404,'local-login-disabled');
      for(const [ticket,expires] of tickets)if(expires<=Date.now())tickets.delete(ticket);
      if(url.pathname==='/api/local-launch'){
        await checkAccessCode(req);
        if(tickets.size>=32)tickets.delete(tickets.keys().next().value!);
        const ticket=key();tickets.set(hash(ticket).toString('hex'),Date.now()+60000);json(res,200,{ticket});return;
      }
      const input=await body(req),id=typeof input.ticket==='string'&&input.ticket.length<=128?hash(input.ticket).toString('hex'):'';
      const expires=tickets.get(id);tickets.delete(id);
      if(!expires||expires<=Date.now())throw new HttpError(401,'invalid-launch-ticket');
      createSession(res,reqOrigin);return;
    }
    if(method==='POST'&&url.pathname==='/api/login'){
      if(accessMode==='private-network')throw new HttpError(404,'pairing-disabled');
      await checkAccessCode(req);createSession(res,reqOrigin);return;
    }
    // Explicit owner configuration trusts access to the private network. Keep a
    // browser session and CSRF token so external websites cannot operate it.
    if(method==='GET'&&url.pathname==='/api/session'&&accessMode==='private-network'){
      try{const {session}=sessionFor(req,reqOrigin);json(res,200,{csrf:session.csrf});}
      catch(error){if(!(error instanceof HttpError)||error.status!==401)throw error;createSession(res,reqOrigin);}
      return;
    }
    const {id,session}=sessionFor(req,reqOrigin);
    if(method==='POST'&&req.headers['x-mira-csrf']!==session.csrf)throw new HttpError(403,'csrf-required');
    if(method==='GET'&&url.pathname==='/api/session'){json(res,200,{csrf:session.csrf});return;}
    if(method==='POST'&&url.pathname==='/api/logout'){
      await body(req);endSession(id);res.setHeader('Set-Cookie',cookieFor(reqOrigin,'',0));json(res,200,{ok:true});return;
    }
    if(method==='GET'&&url.pathname==='/api/main-routes'){
      if(!options.mainRoutes)throw new HttpError(404,'main-routes-disabled');
      json(res,200,{items:await options.mainRoutes.status(),last:options.mainRoutes.last()});return;
    }
    if(method==='POST'&&url.pathname==='/api/main-route'){
      if(!options.mainRoutes)throw new HttpError(404,'main-routes-disabled');
      const input=await body(req);
      if(Object.keys(input).some(k=>!['route','model','effort'].includes(k))||typeof input.route!=='string'||!/^[a-z]{1,16}$/.test(input.route)||
        (input.model===undefined)!==(input.effort===undefined)||
        input.model!==undefined&&(typeof input.model!=='string'||!/^~?[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(input.model)||input.model.includes('..')||
          typeof input.effort!=='string'||!/^[a-z]{1,8}$/.test(input.effort)))throw new HttpError(400,'invalid-main-route');
      json(res,200,await options.mainRoutes.change(input.route,input.model===undefined?undefined:{model:input.model,effort:String(input.effort)}));return;
    }
    if(method==='POST'&&url.pathname==='/api/reserve'){
      if(!options.setReservePercent)throw new HttpError(404,'reserve-update-disabled');
      const input=await body(req);
      if(Object.keys(input).some(k=>k!=='reservePercent')||typeof input.reservePercent!=='number'||
        !Number.isInteger(input.reservePercent)||input.reservePercent<0||input.reservePercent>=100)
        throw new HttpError(400,'invalid-reserve-percent');
      currentReserve=await options.setReservePercent(input.reservePercent);
      json(res,200,{reservePercent:currentReserve});return;
    }
    if(method==='GET'&&url.pathname==='/api/projects'){
      if(!options.conversations)throw new HttpError(404,'conversations-disabled');json(res,200,service.projects());return;
    }
    if(url.pathname==='/api/conversations'){
      if(!options.conversations)throw new HttpError(404,'conversations-disabled');
      if(method==='GET'){
        if(url.searchParams.has('q')||url.searchParams.has('cursor')){
          const page=await service.searchConversations(url.searchParams.get('q')??'',url.searchParams.get('trash')==='true',url.searchParams.get('cursor')??undefined);
          sessionFor(req,reqOrigin);json(res,200,withStarts(page));return;
        }
        const cursor=url.searchParams.get('before'),page=service.inbox.conversations(cursor===null?undefined:memoryOffset(cursor),url.searchParams.get('trash')==='true');
        json(res,200,withStarts(page));return;
      }
      const input=await body(req);if(typeof input.clientRequestId!=='string')throw new HttpError(400,'invalid-inbox-id');
      if(Object.keys(input).some(key=>!['clientRequestId','projectId'].includes(key)))throw new HttpError(400,'conversation-project-selection-unavailable');
      if(input.projectId!==undefined&&typeof input.projectId!=='string')throw new HttpError(400,'invalid-conversation-project');
      json(res,201,service.createConversation(input.clientRequestId,input.projectId as string|undefined));return;
    }
    const selected=url.searchParams.get('conversation')??options.conversationId;
    const {workId,conversationId}=options.conversations?{workId:service.inbox.conversation(selected).workId,conversationId:selected}:options;
    if(!options.conversations&&selected!==options.conversationId)throw new HttpError(404,'conversation-not-found');
    if(method==='GET'&&url.pathname==='/api/conversations/branch'){
      if(!options.conversations)throw new HttpError(404,'conversations-disabled');
      json(res,200,{branch:service.branchDraft(conversationId)});return;
    }
    if(method==='GET'&&url.pathname==='/api/conversations/branch-selection'){
      if(!options.conversations)throw new HttpError(404,'conversations-disabled');
      json(res,200,service.branchSelection(conversationId,url.searchParams.get('cutoff')??'',memoryOffset(url.searchParams.get('after'))));return;
    }
    if(method==='GET'&&url.pathname==='/api/conversations/input'){
      if(!options.conversations)throw new HttpError(404,'conversations-disabled');
      const sourceCursor=service.inbox.sourceCursor();
      const item=await service.conversationInput(conversationId,url.searchParams.get('id')??'');
      if(sourceCursor!==service.inbox.sourceCursor())throw Error('conversation-search-changed');
      sessionFor(req,reqOrigin);json(res,200,{id:item.id,message:item.message,revision:item.binding.revision,state:item.state,sourceCursor,
        ...(item.outcome?{answer:item.outcome.message}:{})});return;
    }
    if(method==='GET'&&url.pathname==='/api/state'){
      const view=await state(workId,conversationId),modes=options.conversations?service.inbox.modes(conversationId):undefined;
      json(res,200,{...view,conversationsEnabled:!!options.conversations,
        ...(modes?{modes,permissionMode:modes.permissionMode??defaultPermissionMode,defaultPermissionMode}:{}),
        trashed:options.conversations&&service.inbox.conversationTrashed(conversationId)});return;
    }
    if(method==='GET'&&url.pathname==='/api/files'){json(res,200,service.files(conversationId));return;}
    if(method==='GET'&&url.pathname==='/api/files/preview'){
      const uploadId=url.searchParams.get('uploadId')??'',sha256=url.searchParams.get('sha256')??'',revision=Number(url.searchParams.get('revision'));
      if(!/^[A-Za-z0-9_-]{1,120}$/.test(uploadId)||!/^[a-f0-9]{64}$/.test(sha256))throw new HttpError(400,'invalid-file-preview-query');
      const preview=await service.previewFile(conversationId,uploadId,sha256,integer(revision),memoryOffset(url.searchParams.get('offset')));
      // Keep the session and withdrawal checks after the awaited preview.
      sessionFor(req,reqOrigin);service.assertFilePreviewCurrent(conversationId,preview);json(res,200,preview);return;
    }
    if(method==='POST'&&url.pathname==='/api/files'){
      const policy=service.inputFilePolicy(conversationId);if(!policy.enabled)throw new HttpError(400,'input-files-not-enabled');
      const input=await body(req,policy.maxBodyBytes);
      if(Object.keys(input).some(key=>!['clientUploadId','file'].includes(key))||typeof input.clientUploadId!=='string')throw new HttpError(400,'invalid-file-draft-query');
      json(res,201,await service.uploadFile(conversationId,input.clientUploadId,input.file));return;
    }
    if(method==='POST'&&url.pathname==='/api/images'){
      const input=await body(req,6*1024*1024);
      if(Object.keys(input).some(key=>!['dataBase64','name'].includes(key))||typeof input.dataBase64!=='string'||
        (input.name!==undefined&&typeof input.name!=='string'))throw new HttpError(400,'invalid-image-upload');
      json(res,201,service.saveImage(conversationId,input.dataBase64,typeof input.name==='string'?input.name:''));return;
    }
    if(method==='GET'&&url.pathname==='/api/outputs'){json(res,200,await service.outputFiles(workId));return;}
    if(method==='GET'&&url.pathname==='/api/workspace-diffs'){json(res,200,await service.workspaceDiffs(workId));return;}
    if(method==='POST'&&url.pathname==='/api/workspace-restore'){
      const input=await body(req);
      if(Object.keys(input).some(k=>!['writeId','path','expectedCurrentHash'].includes(k))||typeof input.writeId!=='string'||!/^artifact-[a-f0-9]{64}$/.test(input.writeId)||
        typeof input.path!=='string'||!input.path||input.path.length>240||
        !Object.hasOwn(input,'expectedCurrentHash')||
        (input.expectedCurrentHash!==null&&(typeof input.expectedCurrentHash!=='string'||!/^[a-f0-9]{64}$/.test(input.expectedCurrentHash))))throw new HttpError(400,'invalid-workspace-restore');
      json(res,200,await service.restoreWorkspaceFile(workId,input.writeId,input.path,input.expectedCurrentHash as string|null));return;
    }
    if(method==='GET'&&url.pathname==='/api/outputs/download'){
      const publicationId=url.searchParams.get('publicationId')??'',fileId=url.searchParams.get('fileId')??'';
      if(!/^artifact-[a-f0-9]{64}$/.test(publicationId)||!/^[a-f0-9]{64}$/.test(fileId))throw new HttpError(400,'invalid-output-file-query');
      let file;try{file=await service.outputRead(workId,publicationId,fileId);}catch{throw new HttpError(404,'output-file-not-readable');}
      const encoded=encodeURIComponent(file.name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200,{'Content-Type':file.mimeType==='image/png'?'image/png':'text/plain; charset=utf-8',
        'Content-Disposition':`attachment; filename="mira-output.${file.mimeType==='image/png'?'png':'txt'}"; filename*=UTF-8''${encoded}`,
        'Content-Length':file.byteLength,'X-Mira-Content-SHA256':file.sha256});res.end(file.bytes);return;
    }
    if(method==='GET'&&url.pathname==='/api/workspace-image'){
      const relPath=url.searchParams.get('path')??'';
      if(!relPath||relPath.length>240)throw new HttpError(400,'invalid-workspace-image-query');
      let image;
      try{image=await service.workspaceImage(workId,relPath);}
      catch(error){throw error instanceof Error&&error.message==='workspace-image-invalid'?new HttpError(400,'workspace-image-invalid'):new HttpError(404,'workspace-image-not-found');}
      res.writeHead(200,{'Content-Type':image.mimeType,'Content-Length':image.byteLength});res.end(image.bytes);return;
    }
    if(method==='GET'&&url.pathname==='/api/topics'){
      json(res,200,await service.topicBrowse(workId,url.searchParams.get('query')??'',memoryOffset(url.searchParams.get('offset')),url.searchParams.get('view')??undefined));return;
    }
    if(method==='GET'&&url.pathname==='/api/topics/record'){
      json(res,200,{record:await service.topicInspect(workId,url.searchParams.get('id')??'')});return;
    }
    if(method==='GET'&&url.pathname==='/api/memory'){
      const retracted=url.searchParams.get('retracted');
      if(retracted!==null&&!['0','1'].includes(retracted))throw new HttpError(400,'invalid-memory-query');
      json(res,200,await service.memoryBrowse(workId,url.searchParams.get('query')??'',memoryOffset(url.searchParams.get('offset')),
        retracted==='1',url.searchParams.get('view')??undefined));return;
    }
    if(method==='GET'&&url.pathname==='/api/memory/record'){
      json(res,200,await service.memoryInspect(workId,url.searchParams.get('id')??'',memoryOffset(url.searchParams.get('offset'))));return;
    }
    if(method==='GET'&&url.pathname==='/api/memory/version'){
      const version=memoryOffset(url.searchParams.get('version'));if(version<1)throw new HttpError(400,'invalid-memory-query');
      json(res,200,{record:await service.memoryVersion(workId,url.searchParams.get('id')??'',version)});return;
    }
    if(method==='GET'&&url.pathname==='/api/diary'){json(res,200,await service.miraSelf(workId));return;}
    if(method==='GET'&&url.pathname==='/api/memory/export'){
      const packet=await service.memoryExport(workId);if(!packet)throw new HttpError(404,'memory-disabled');
      res.setHeader('Content-Disposition','attachment; filename="mira-memory.json"');json(res,200,packet);return;
    }
    if(method==='GET'&&url.pathname==='/api/events'){
      const raw=req.headers['last-event-id']??url.searchParams.get('after')??'0';
      if(typeof raw!=='string'||!/^\d{1,16}$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw new HttpError(400,'invalid-event-cursor');
      let cursor=Number(raw);
      if(streams.size>=32||[...streams.values()].filter(item=>item.session===id).length>=4)throw new HttpError(429,'too-many-streams');
      res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'keep-alive'});res.flushHeaders();
      let sending=false,pending=false;
      const send=()=>{
        pending=true;if(sending)return;sending=true;
        void(async()=>{
          while(pending&&!res.writableEnded&&!res.destroyed){
            pending=false;
            if(!sessions.has(id)||session.expires<=Date.now()){res.end();return;}
            let events;
            do{events=await service.events(conversationId,cursor,100);
              // Awaited source inspection must not revive a closed/revoked stream.
              if(res.writableEnded||res.destroyed)return;
              if(!sessions.has(id)||session.expires<=Date.now()){res.end();return;}
              for(const event of events){cursor=event.sequence;
                if(!res.write(`id: ${cursor}\nevent: update\ndata: ${JSON.stringify(event)}\n\n`)){res.end();return;}
              }
            }while(events.length===100&&!res.writableEnded);
          }
        })().catch(()=>res.end()).finally(()=>{sending=false;if(pending&&!res.writableEnded&&!res.destroyed)send();});
      };
      const unsubscribe=service.subscribe(send);
      const unsubscribeLive=liveStreamHub.subscribe(ev=>{
        if(res.writableEnded||res.destroyed||!sessions.has(id)||session.expires<=Date.now())return;
        if(!ev.workId||ev.workId!==workId)return;
        if(ev.kind==='delta'||ev.kind==='delta-done'){
          if(!res.write(`event: delta\ndata: ${JSON.stringify(ev)}\n\n`))res.end();
        }else if(ev.kind==='steps'){
          if(!res.write(`event: steps\ndata: ${JSON.stringify(ev.steps)}\n\n`))res.end();
        }else if(ev.kind==='dispatch'){
          if(!res.write(`event: dispatch\ndata: ${JSON.stringify(ev.jobs)}\n\n`))res.end();
        }else if(ev.kind==='approvals'){
          if(!res.write(`event: approvals\ndata: ${JSON.stringify(ev.approvals)}\n\n`))res.end();
        }
      });
      const timer=setInterval(()=>{if(session.expires<=Date.now())res.end();else if(!res.write(': keepalive\n\n'))res.end();},20000);timer.unref();
      const dispose=()=>{unsubscribe();unsubscribeLive();clearInterval(timer);streams.delete(res);};
      streams.set(res,{session:id,dispose});res.once('close',dispose);send();return;
    }
    if(method!=='POST')throw new HttpError(404,'not-found');
    const input=await body(req);
    switch(url.pathname){
      case '/api/conversations/branch':{
        if(!options.conversations)throw new HttpError(404,'conversations-disabled');
        if(Object.keys(input).some(key=>!['clientRequestId','cutoffRequestId','carriedRequestIds'].includes(key))||
          typeof input.clientRequestId!=='string'||typeof input.cutoffRequestId!=='string'||!Array.isArray(input.carriedRequestIds)||
          input.carriedRequestIds.some(id=>typeof id!=='string'))throw new HttpError(400,'invalid-branch-selection');
        json(res,201,service.createBranch(input.clientRequestId,conversationId,input.cutoffRequestId,input.carriedRequestIds as string[]));return;
      }
      case '/api/conversations/pin':{
        if(!options.conversations)throw new HttpError(404,'conversations-disabled');
        if(Object.keys(input).some(k=>!['conversationId','pinned'].includes(k))||typeof input.conversationId!=='string'||typeof input.pinned!=='boolean')throw new HttpError(400,'invalid-conversation-pin');
        json(res,200,service.setConversationPinned(input.conversationId,input.pinned));return;
      }
      case '/api/conversations/modes':{
        if(!options.conversations)throw new HttpError(404,'conversations-disabled');
        const keys=Object.keys(input);
        if(keys.some(k=>!['conversationId','privacy','discussion','permissionMode'].includes(k))||typeof input.conversationId!=='string'||keys.length<2||
          (input.privacy!==undefined&&typeof input.privacy!=='boolean')||(input.discussion!==undefined&&typeof input.discussion!=='boolean')||
          (input.permissionMode!==undefined&&!isPermissionMode(input.permissionMode)))
          throw new HttpError(400,'invalid-conversation-modes');
        if(input.conversationId!==conversationId)throw new HttpError(400,'invalid-conversation-modes');
        json(res,200,service.inbox.setConversationModes(input.conversationId,{privacy:input.privacy,
          discussion:input.discussion,permissionMode:input.permissionMode}));return;
      }
      case '/api/conversations/rename':{
        if(!options.conversations)throw new HttpError(404,'conversations-disabled');
        if(Object.keys(input).some(k=>!['conversationId','title','expectedTitle'].includes(k))||typeof input.conversationId!=='string'||typeof input.title!=='string'||typeof input.expectedTitle!=='string')throw new HttpError(400,'invalid-conversation-title');
        json(res,200,service.renameConversation(input.conversationId,input.title,input.expectedTitle));return;
      }
      case '/api/style/revert':{
        if(Object.keys(input).some(k=>k!=='changeId')||typeof input.changeId!=='number'||!Number.isSafeInteger(input.changeId)||input.changeId<1)
          throw new HttpError(400,'invalid-style-revert');
        json(res,200,await service.styleRevert(workId,input.changeId));return;
      }
      case '/api/memory/edit':case '/api/memory/delete':{
        const remove=url.pathname==='/api/memory/delete',allowed=remove?['id','version']:['id','version','title','statement'];
        if(Object.keys(input).some(k=>!allowed.includes(k))||typeof input.id!=='string'||typeof input.version!=='number'||!Number.isSafeInteger(input.version)||input.version<1||
          (!remove&&((input.title!==undefined&&typeof input.title!=='string')||(input.statement!==undefined&&typeof input.statement!=='string')||(input.title===undefined&&input.statement===undefined))))
          throw new HttpError(400,'invalid-memory-edit');
        const change=remove?{remove:true}:{...(input.title!==undefined?{title:input.title as string}:{}),...(input.statement!==undefined?{statement:input.statement as string}:{})};
        const receipt=await service.memoryOwnerEdit(workId,input.id,input.version,change);
        json(res,200,{ok:true,id:input.id,version:(receipt as {version?:number})?.version??null});return;
      }
      case '/api/conversations/trash':{
        if(!options.conversations)throw new HttpError(404,'conversations-disabled');
        if(Object.keys(input).some(k=>!['conversationId','trashed'].includes(k))||typeof input.conversationId!=='string'||typeof input.trashed!=='boolean')throw new HttpError(400,'invalid-conversation-trash');
        json(res,200,service.setConversationTrashed(input.conversationId,input.trashed));return;
      }
      case '/api/provider-usage/refresh':{
        if(Object.keys(input).length)throw new HttpError(400,'invalid-provider-usage-refresh');
        json(res,200,await service.refreshProviderUsage(workId));return;
      }
      case '/api/messages':{
        if(Object.hasOwn(input,'attachmentManifest')||(Object.hasOwn(input,'attachments')&&!service.inputFilePolicy().enabled))throw new HttpError(400,'input-files-not-enabled');
        if(Object.keys(input).some(key=>!['clientRequestId','message','revision','attachments','rerunOf','images'].includes(key)))throw new HttpError(400,'invalid-message');
        if(typeof input.clientRequestId!=='string'||typeof input.message!=='string'||input.rerunOf!==undefined&&typeof input.rerunOf!=='string')throw new HttpError(400,'invalid-message');
        const images=input.images===undefined?undefined:validateImageRefs(input.images);
        const item=await service.submit(conversationId,input.clientRequestId,workId,input.message,integer(input.revision),input.attachments as Parameters<MainService['submit']>[5],input.rerunOf as string|undefined,images);json(res,202,item);return;
      }
      case '/api/files/discard':{
        if(Object.keys(input).some(key=>!['uploadId','revision'].includes(key))||typeof input.uploadId!=='string')throw new HttpError(400,'invalid-file-draft-query');
        json(res,200,service.discardFile(conversationId,input.uploadId,integer(input.revision)));return;
      }
      case '/api/files/withdraw':{
        if(Object.keys(input).some(key=>!['uploadId','revision','operationId'].includes(key))||typeof input.uploadId!=='string'||typeof input.operationId!=='string')throw new HttpError(400,'invalid-file-draft-query');
        json(res,200,await service.withdrawFile(conversationId,input.uploadId,integer(input.revision),input.operationId));return;
      }
      case '/api/reconcile':{
        // The owner's answer to a call whose result never came back (2026-12-02): record it as unfinished.
        // Nothing is resent (protection 7); the attempt, its count and its usage stay as they were.
        if(Object.keys(input).some(k=>!['callId','target'].includes(k))||typeof input.callId!=='string'||!input.callId||input.callId.length>300||
          (input.target!==undefined&&input.target!=='main'&&input.target!=='worker'))throw new HttpError(400,'invalid-reconcile');
        if(service.activeWorkCount>0)throw new HttpError(409,'reconcile-busy');
        try{
          await service.reconcile(workId,input.target==='worker'?'worker':'main',input.callId,{outcome:'sent-unknown',executionStopped:true,
            evidence:'owner marked this call unfinished in the web page; the host was not running it; nothing was resent'});
        }catch(error){
          const code=error instanceof Error?error.message:'';
          if(code==='service-work-busy'||code==='main-busy')throw new HttpError(409,'reconcile-busy');
          if(code==='recovery-selection-required-see-status'||code==='unknown-worker-attempt')throw new HttpError(404,code);
          if(['recovery-executor-still-live','recovery-executor-not-local','request-not-reconcilable','recovery-outcome-mismatch',
            'reconciliation-conflict','recovery-outside-work'].includes(code))throw new HttpError(409,code);
          throw error;
        }
        break;
      }
      case '/api/stop':await service.stopWork(workId);break;
      case '/api/resume':service.resumeWork(workId);break;
      case '/api/amend':await service.amend(workId,integer(input.revision));break;
      case '/api/approvals':{
        if(Object.keys(input).some(k=>!['id','decision'].includes(k))||typeof input.id!=='string'||!input.id||input.id.length>120||
          (input.decision!=='allow-once'&&input.decision!=='allow-conversation'&&input.decision!=='deny'))
          throw new HttpError(400,'invalid-approval');
        if(!approvalGate.resolve(workId,input.id,input.decision as ApprovalDecision))throw new HttpError(404,'approval-not-found');
        json(res,200,{ok:true,pendingApprovals:approvalGate.pendingFor(workId)});return;
      }
      default:throw new HttpError(404,'not-found');
    }
    json(res,200,await state(workId,conversationId));
  }
  const server=createServer((req,res)=>{void handle(req,res).catch(error=>{
    if(res.headersSent){res.end();return;}
    const known=error instanceof HttpError,code=error instanceof Error?error.message:'';
    const conflict=['branch-request-conflict','conversation-creation-kind-conflict','branch-source-unavailable','branch-source-input-unfinished','branch-source-busy','branch-source-unsettled','branch-source-changed','branch-native-work-unsettled','branch-native-termination-unconfirmed','branch-source-runtime-unqualified','rerun-source-unfinished-or-routed','rerun-already-pending','conversation-search-changed','conversation-title-changed','conversation-work-active','conversation-trashed','stale-service-revision','inbox-request-conflict','conversation-project-conflict','work-transition-in-progress','service-state-changed','memory-view-changed','topic-view-changed','memory-edit-stale','memory-edit-while-running','main-busy','workspace-restore-while-running','workspace-file-changed-on-disk','workspace-file-changed-before-write',
      'file-revision-conflict','file-draft-conflict','file-withdrawal-conflict','file-not-accepted','file-not-draft','file-withdrawal-resolution-conflict','file-unavailable','file-withdrawal-pending'].includes(code);
    const invalid=['invalid-branch-selection','invalid-branch-cursor','branch-cutoff-outside-source','branch-selection-outside-cutoff','branch-draft-too-large-select-fewer-requirements','rerun-outside-conversation','invalid-conversation-query','invalid-conversation-pin','input-contains-nul','invalid-conversation-title','invalid-inbox-id','invalid-inbox-input','invalid-conversation-project','invalid-memory-query','invalid-memory-id','invalid-memory-edit','memory-edit-sensitive','invalid-conversation-cursor','invalid-topic-query',
      'invalid-inbox-attachments','invalid-file-id','invalid-file-revision','invalid-file-preview-query','invalid-input-file-envelope','invalid-input-file-base64','invalid-input-file-name',
      'invalid-input-file-media-type','unsupported-input-file-format','input-file-not-utf8-text','input-files-not-enabled','invalid-pasted-images','invalid-image-upload','unsupported-image-format','model-images-unsupported','pasted-image-project-route-unsupported','workspace-path-not-writable','invalid-approval'].includes(code);
    const missing=['conversation-input-not-found','memory-disabled','memory-not-in-scope','stale-memory-version','conversation-not-found','conversation-project-not-configured','conversation-topic-source-unavailable','topics-disabled',
      'file-draft-not-found','input-file-unavailable','input-file-byte-identity-conflict','pasted-image-not-found','workspace-backup-unavailable','approval-not-found'].includes(code);
    const large=code==='input-file-too-large'||code==='pasted-image-storage-full'||code==='pasted-image-too-large';
    // An unexpected failure is written to the host log (local only), so a broken page can be traced without a debugger.
    if(!known&&!large&&!conflict&&!invalid&&!missing)console.error('host-operation-failed',req.method,(req.url??'').split('?')[0],error instanceof Error?error.stack:String(error));
    json(res,known?error.status:large?413:conflict?409:invalid?400:missing?404:500,{error:known||large||conflict||invalid||missing?code:'host-operation-failed',
      ...(code==='conversation-title-changed'&&error instanceof Error&&error.cause&&typeof error.cause==='object'&&'currentTitle' in error.cause&&typeof error.cause.currentTitle==='string'?{currentTitle:error.cause.currentTitle}:{})});
  });});
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(options.port??8787,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
  const address=server.address();if(!address||typeof address==='string')throw Error('invalid-web-address');
  localOrigin=`http://127.0.0.1:${address.port}`;origin=externalOrigin??localOrigin;
  try{restoreSessions();}catch(error){await new Promise<void>(resolve=>server.close(()=>resolve()));throw error;}
  let closed:Promise<void>|undefined;
  return {origin,localOrigin,close:()=>closed??=(async()=>{
    closing=true;for(const [res,item] of streams){item.dispose();res.end();}sessions.clear();
    await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});
  })()};
}
