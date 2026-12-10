import {spawnSync} from 'node:child_process';
import {lstatSync,realpathSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter,posix,win32} from 'node:path';

export type Tier = 'L0' | 'L1' | 'L2' | 'L3';
export type PermissionMode = 'plan' | 'default' | 'full-auto';
export type WriteOp = 'create' | 'modify' | 'delete';
export type EffectiveDecision = 'allow' | 'ask' | 'deny';
export type PermissionDecision = {tier: Tier; reason: string; category: string; needsJudge?: boolean};
export type GitProbeResult = {inWorkTree: boolean; repoRoot?: string; ignored?: boolean};
export type GitRunner = (targetPath: string) => GitProbeResult;
export type PermissionConfig = {readRoots?: string[]; extraDeniedPaths?: string[]; defaultMode?: PermissionMode};
export type ValidatedPermissionsConfig = {readRoots: string[]; extraDeniedPaths: string[]; defaultMode: PermissionMode};
export type PermissionPolicy = {
  readRoots?: readonly string[]; extraDeniedPaths?: readonly string[]; defaultMode?: PermissionMode;
  protectedPaths?: readonly string[]; dailyUseRoot?: string; homeDir?: string; platform?: NodeJS.Platform;
  mainIsLocal?: boolean; gitRunner?: GitRunner;
};

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value==='plan'||value==='default'||value==='full-auto';
}

const driveRoot=/^[a-z]:[\\/]$/i;
const windowsAbsolute=/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/.?][^\\/]*[\\/][^\\/]+)/i;
const pathText=(value: unknown): value is string=>typeof value==='string'&&value.trim()!==''&&!value.includes('\0');
let fixedDrives: string[]|undefined;

export function defaultReadRoots(platform=process.platform,homeDir=homedir()): string[] {
  if(platform!=='win32')return [homeDir];
  const systemRoot=/^[a-z]:$/i.test(process.env.SystemDrive??'')?process.env.SystemDrive+'\\'
    :win32.parse(homeDir).root||'C:\\';
  if(process.platform!=='win32')return [systemRoot];
  if(!fixedDrives){
    const powershell=win32.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const scan=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command',
      '[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 3 } | ForEach-Object { $_.Name }'],
      {encoding:'utf8',windowsHide:true,timeout:5000});
    fixedDrives=scan.status===0?scan.stdout.split(/\r?\n/).map(line=>line.trim()).filter(root=>driveRoot.test(root)):[];
    if(!fixedDrives.length)fixedDrives=[systemRoot];
  }
  return [...fixedDrives];
}

export function validatePermissionsConfig(input: unknown,options: {
  platform?: NodeJS.Platform; homeDir?: string; defaultReadRoots?: ()=>string[];
}={}): ValidatedPermissionsConfig {
  if(input===undefined)input={};
  const invalid=()=>Error('invalid-host-permissions');
  if(!input||typeof input!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(input))||
    Reflect.ownKeys(input).some(key=>key!=='readRoots'&&key!=='extraDeniedPaths'&&key!=='defaultMode'))throw invalid();
  const {readRoots,extraDeniedPaths=[],defaultMode='default'}=input as Record<string,unknown>;
  if(!isPermissionMode(defaultMode))throw invalid();
  const windows=(options.platform??process.platform)==='win32',paths=windows?win32:posix;
  function roots(value: unknown,allowEmpty: boolean): string[] {
    if(!Array.isArray(value)||(!allowEmpty&&!value.length))throw invalid();
    return Array.from(value,path=>{
      if(!pathText(path)||!(windows?windowsAbsolute.test(path):posix.isAbsolute(path)))throw invalid();
      return paths.resolve(path);
    });
  }
  return {readRoots:readRoots===undefined?(options.defaultReadRoots?.()??defaultReadRoots(options.platform,options.homeDir)):roots(readRoots,false),
    extraDeniedPaths:roots(extraDeniedPaths,true),defaultMode};
}

type PathViews = {lexical: string; real?: undefined} |
  {lexical: string; real: string; destination: string; requested: string};
const pathList=(views: PathViews)=>views.real&&views.real!==views.lexical?[views.lexical,views.real]:[views.lexical];
const pilotCache='.cache/mira-vllm-pilot';
const dailyUsePath='Documents/DEV/work/mira-daily-use';
const credentialChildren=['.ssh','.codex','.claude','.config/gh','.aws','.azure','.docker/config.json','.git-credentials','.npmrc',pilotCache];
const credentialBasename=/^(?:login data(?: for account)?|cookies|local state|cookies\.sqlite|logins\.json|key4\.db|id_rsa.*|id_ed25519.*|\.env(?:\..*)?)$/i;
const credentialExtension=/\.(?:pem|key)$/i;
const geminiCredentials=/(?:auth|cred|token|secret|(?:api|private|access)[_-]?key|account|(?:^|[._-])key(?:s|pair)?(?:[._-]|$)|^\.env)/i;
const windowsHive=/\/windows\/(?:system32\/config\/(?:regback\/)?|repair\/)(?:sam|security|system)(?:\.log[^/]*|\.sav)?(?:\/|$)/i;
const stateFilename=/^(?:service\.sqlite.*|main\.sqlite.*|work-authority\.sqlite.*|openrouter-budget\.sqlite.*|mira-host.*\.json|access\.json|.*\.local-sessions\.json|permission-policy.*\.json|permission-audit.*\.jsonl)$/i;
const systemDir=/^[a-z]:\/(?:windows|program files[^/]*|programdata)(?:\/|$)/i;
const securityCoreSource=/(?:^|\/)src\/runtime\/(?:host\/(?:permission-policy|approval-gate)\.ts|main\/machine-tools\.ts)$/i;

function pathPolicy(policy: PermissionPolicy) {
  const platform=policy.platform??process.platform,windows=platform==='win32',paths=windows?win32:posix;
  const hostHome=homedir(),home=policy.homeDir??hostHome;
  // A different lookup home must not move the host owner's Windows paths.
  const ownerHome=windows&&windowsAbsolute.test(hostHome)?hostHome:home;
  const cwd=windows&&!windowsAbsolute.test(process.cwd())?(win32.parse(home).root||'C:\\'):process.cwd();
  const key=(path: string)=>windows?path.replaceAll('\\','/').toLowerCase():path;
  const inside=(file: string,root: string)=>file===root||file.startsWith(root.endsWith('/')?root:root+'/');

  function views(input: string,base=cwd): PathViews|undefined {
    if(!pathText(input))return;
    let raw=/^~(?:[\\/]|$)/.test(input)?home+input.slice(1).replaceAll('\\','/'):input;
    if(windows){
      raw=raw.replaceAll('/','\\').replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'');
      if(/^\\\\[.?]\\/.test(raw)||/^[a-z]:(?!\\)/i.test(raw))return;
      // Win32 strips trailing dots and spaces and interprets a colon after the drive as a stream.
      raw=raw.split('\\').map((part,index)=>{
        if(index===0&&/^[a-z]:$/i.test(part))return part;
        const name=part.split(':',1)[0]??'';
        return /^(?:\.|\.\.) *$/.test(name)?name.trimEnd():name.replace(/[. ]+$/,'');
      }).join('\\');
      if(!raw)return;
    }
    const absolute=paths.isAbsolute(raw)?(windows&&!windowsAbsolute.test(raw)?win32.parse(base).root+raw.slice(1):raw):base+paths.sep+raw;
    const normalized=paths.resolve(absolute),lexical=key(normalized);
    const at=(destination: string)=>({lexical,real:key(destination),destination,requested:absolute});
    if(platform!==process.platform)return at(normalized);
    let parent=absolute;
    const tail: string[]=[];
    // Keep dot segments until the OS resolves the existing prefix.
    for(;;){
      try{return at(paths.resolve(realpathSync.native(parent),...tail));}
      catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')return {lexical};
        try{if(lstatSync(parent).isSymbolicLink())return {lexical};}
        catch(missing){if((missing as NodeJS.ErrnoException).code!=='ENOENT')return {lexical};}
        const next=paths.dirname(parent);
        if(next===parent)return at(normalized);
        tail.unshift(paths.basename(parent));
        parent=next;
      }
    }
  }

  const normalizeRoots=(roots: readonly string[])=>roots.flatMap(root=>{
    const path=views(root);
    return path?pathList(path):[];
  });
  const denied=normalizeRoots([...credentialChildren.map(child=>paths.join(home,child)),
    ...(ownerHome!==home?[paths.join(ownerHome,pilotCache)]:[]),...(policy.extraDeniedPaths??[])]);
  const gemini=normalizeRoots([paths.join(home,'.gemini')]);
  const protectedPaths=normalizeRoots(policy.protectedPaths??[]);
  const dailyRoots=normalizeRoots(policy.dailyUseRoot?[policy.dailyUseRoot]:windows?[paths.join(ownerHome,dailyUsePath)]:[]);
  const homes=normalizeRoots([home]);
  const within=(file: string,roots: readonly string[])=>roots.some(root=>inside(file,root));
  const credential=(file: string)=>{
    const basename=file.split('/').at(-1)??'';
    return within(file,denied)||credentialBasename.test(basename)||credentialExtension.test(basename)||
      (windows&&windowsHive.test(file))||
      gemini.some(root=>inside(file,root)&&file.slice(root.length+1).split('/').some(name=>geminiCredentials.test(name)));
  };
  const protectedWrite=(file: string)=>within(file,protectedPaths)||(windows&&systemDir.test(file))||
    file.split('/').some(name=>name==='.git'||stateFilename.test(name));

  return {views,normalizeRoots,inside,credential,protectedWrite,homes,dailyRoots,platform,cwd};
}

const decision=(tier: Tier,category: string,reason: string,needsJudge=false): PermissionDecision=>
  ({tier,category,reason,...(needsJudge?{needsJudge:true}:{})});
const invalidPath=()=>decision('L3','invalid-path','路徑無效或無法確認實際位置。');
const credentialDenied=()=>decision('L3','credential-denied','路徑含有憑證或在主機禁止存取的範圍。');

export function classifyRead(path: string,policy: PermissionPolicy={}): PermissionDecision {
  const scope=pathPolicy(policy),target=scope.views(path);
  if(!target)return invalidPath();
  if(pathList(target).some(scope.credential))return credentialDenied();
  if(!target.real)return invalidPath();
  const roots=scope.normalizeRoots(policy.readRoots??defaultReadRoots(scope.platform,policy.homeDir));
  return pathList(target).every(file=>roots.some(root=>scope.inside(file,root)))
    ?decision('L0','read-allowed','路徑在允許讀取的範圍。')
    :decision('L3','read-outside-roots','路徑超出主機設定的讀取範圍。');
}

/** Use the same path interpretation for filesystem access and policy classification. */
export function resolvePermissionPath(path: string,policy: PermissionPolicy) {
  const views=pathPolicy(policy).views(path);
  if(views?.real!==undefined)return {requested:views.requested,destination:views.destination};
}

function defaultGitRunner(target: string): GitProbeResult {
  const paths=process.platform==='win32'?win32:posix;
  let cwd=paths.dirname(target);
  try{
    while(!statSync(cwd,{throwIfNoEntry:false})?.isDirectory()){
      const next=paths.dirname(cwd);
      if(next===cwd)return {inWorkTree:false};
      cwd=next;
    }
    // Resolve from the host's absolute PATH entries before running in the candidate repository.
    const name=process.platform==='win32'?'git.exe':'git';
    const binary=(process.env.PATH??'').split(delimiter).filter(dir=>paths.isAbsolute(dir))
      .map(dir=>paths.join(dir,name)).find(file=>statSync(file,{throwIfNoEntry:false})?.isFile());
    if(!binary)return {inWorkTree:false};
    const git=(args: string[],cwd: string)=>spawnSync(binary,args,{cwd,encoding:'utf8',timeout:5000,windowsHide:true});
    const repo=git(['rev-parse','--show-toplevel'],cwd);
    if(repo.status!==0)return {inWorkTree:false};
    const repoRoot=repo.stdout.replace(/\r?\n$/,'');
    const ignored=git(['check-ignore','-q','--',target],repoRoot);
    if(ignored.status===0||ignored.status===1)return {inWorkTree:true,repoRoot,ignored:ignored.status===0};
  }catch{/* An unavailable Git probe cannot make a file eligible for L1. */}
  return {inWorkTree:false};
}

export function classifyWrite(path: string,op: WriteOp,policy: PermissionPolicy={}): PermissionDecision {
  const scope=pathPolicy(policy),target=scope.views(path);
  if(!target||!['create','modify','delete'].includes(op))return invalidPath();
  const names=pathList(target);
  if(names.some(scope.credential))return credentialDenied();
  if(names.some(scope.protectedWrite))return decision('L3','protected-write','這是系統、Mira 或 Git 的受保護路徑。');
  if(!target.real)return invalidPath();
  if(names.some(file=>scope.dailyRoots.some(root=>scope.inside(file,root))))
    return decision('L2','daily-use-write','會變更 Mira 的日常使用資料。');
  if(names.some(file=>securityCoreSource.test(file)))
    return decision('L2','security-core-write','會變更 Mira 自己的權限與確認核心原始碼。');
  if(op==='delete')return decision('L2','delete','會刪除檔案，需要確認。');
  let git: GitProbeResult;
  try{git=(policy.gitRunner??defaultGitRunner)(target.destination);}
  catch{git={inWorkTree:false};}
  const inTree=git.inWorkTree&&(git.repoRoot
    ?scope.normalizeRoots([git.repoRoot]).some(root=>scope.inside(target.real!,root))
    :policy.gitRunner!==undefined);
  if(!inTree)return decision('L2','outside-git-write','檔案不在可確認的 Git 工作樹內。');
  if(git.ignored)return decision('L2','gitignored-write','這個檔案被 Git 忽略。');
  return decision('L1','git-tracked-write','會在 Git 工作樹內新增或修改檔案，且 Git 未忽略該檔案。');
}

export function effectiveDecision(tier: Tier,mode: PermissionMode,ctx: {
  mainIsLocal: boolean; kind: 'read'|'write'|'command';
}): EffectiveDecision {
  const effectiveMode=ctx.mainIsLocal&&mode==='full-auto'?'default':mode;
  if(tier==='L3')return 'deny';
  if(effectiveMode==='plan')return ctx.kind==='read'&&tier==='L0'?'allow':'deny';
  if(effectiveMode==='default'&&tier==='L2')return 'ask';
  return 'allow';
}

type Segment = {words: string[]; redirects: string[]; substitutions: string[]; pipe: boolean; dynamic: boolean};

function shellEscape(ch: string,next: string,quote: string,windows: boolean): boolean {
  if(!next||quote==="'")return false;
  if(windows)return ch==='\x60';
  return ch==='\\'&&(quote==='"'?/["\\$\x60]/.test(next):/[\s'"\\;|&><()$\x60]/.test(next));
}

function substitutionEnd(command: string,start: number,windows: boolean): number {
  let depth=1,quote='';
  for(let i=start;i<command.length;i++){
    const ch=command[i]!;
    if(shellEscape(ch,command[i+1]??'',quote,windows)){i++;continue;}
    if(quote){if(ch===quote)quote='';continue;}
    if(ch==="'"||ch==='"')quote=ch;
    else if(ch==='(')depth++;
    else if(ch===')'&&--depth===0)return i;
  }
  return -1;
}

function splitCommand(command: string,windows: boolean): Segment[] {
  const segments: Segment[]=[];
  const empty=(): Segment=>({words:[],redirects:[],substitutions:[],pipe:false,dynamic:false});
  let segment=empty(),word='',started=false,redirect=false,quote='';
  function flush(){
    if(started)(redirect?segment.redirects:segment.words).push(word);
    if(started)redirect=false;
    word='';started=false;
  }
  function finish(pipe: boolean){
    flush();segment.pipe=pipe;
    if(segment.words.length||segment.redirects.length||segment.dynamic)segments.push(segment);
    segment=empty();redirect=false;
  }
  for(let i=0;i<command.length;i++){
    const ch=command[i]!,next=command[i+1]??'';
    if(quote!=="'"&&ch==='$'&&next==='('){
      const end=substitutionEnd(command,i+2,windows);
      segment.dynamic=true;
      if(end!==-1){
        segment.substitutions.push(command.slice(i+2,end));
        word+=command.slice(i,end+1);started=true;i=end;continue;
      }
    }
    if(quote!=="'"&&ch==='\x60'){
      segment.dynamic=true;
      if(!windows){
        const end=command.slice(i+1).match(/^(?:\\.|[^\x60\\])*\x60/)?.[0];
        if(end){segment.substitutions.push(end.slice(0,-1));word+=ch+end;started=true;i+=end.length;continue;}
      }
    }
    if(shellEscape(ch,next,quote,windows)){
      if(next!=='\n'){word+=next;started=true;}
      i++;continue;
    }
    if(quote){
      if(ch===quote)quote='';
      else word+=ch;
      continue;
    }
    if(ch==="'"||ch==='"'){quote=ch;started=true;continue;}
    if(ch==='>'||(ch==='&'&&next==='>')){
      const operator=command.slice(i).match(/^(?:&)?>>?(?:&[0-9]+)?/)![0];
      if(!/^(?:[0-9]+|\*)$/.test(word))flush();
      else {word='';started=false;}
      i+=operator.length-1;
      if(!/^>&\d+$/.test(operator)){segment.redirects.push('');redirect=true;}
      continue;
    }
    if(ch==='|'||ch===';'||ch==='\n'||ch==='&'){
      if(ch==='&'&&next!=='&'&&!segment.words.length&&!started&&!redirect)continue; // PowerShell call operator
      const pair=(ch==='|'||ch==='&')&&next===ch;
      finish(ch==='|'&&!pair);
      if(pair)i++;
      continue;
    }
    if(ch==='('||ch===')'||ch==='<'||ch==='{'||ch==='}'){
      flush();segment.dynamic=true;continue;
    }
    if(/\s/.test(ch)){flush();continue;}
    word+=ch;started=true;
  }
  if(quote)segment.dynamic=true;
  finish(false);
  return segments;
}

const exe=(word: string|undefined)=>word?.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/,'')??'';
const fetchers=new Set(['curl','wget','invoke-webrequest','iwr','invoke-restmethod','irm','start-bitstransfer']);
const expressionEvaluators=new Set(['iex','invoke-expression']);
const interpreters=new Set(['sh','bash','zsh','pwsh','powershell','cmd',...expressionEvaluators,'python','python3','node']);
const removers=new Set(['rm','del','erase','remove-item','ri','rmdir','rd']);
const fileWriters=new Set(['out-file','set-content','add-content','tee-object']);
const fileTransfers=new Set(['cp','copy','copy-item','mv','move','move-item']);
const fileCreators=new Set(['mkdir','md','new-item','ni','touch']);
const readers=new Set(['rg','grep','select-string','findstr','ls','dir','get-childitem','gci','pwd','get-location','get-content','gc',
  'cat','type','head','tail','wc','which','where','get-command','pytest','nvidia-smi','cd','set-location',
  'get-winevent','get-eventlog','get-pnpdevice','get-service','get-netadapter','get-netipaddress','get-netipconfiguration',
  'get-dnsclientserveraddress','ipconfig','test-netconnection','ping','tracert','nslookup','netstat','get-physicaldisk',
  'get-disk','get-volume','get-psdrive','get-computerinfo','get-ciminstance','systeminfo','driverquery','tasklist','get-process']);
const registryHive=/^(?:Microsoft\.PowerShell\.Core[\\/])?(?:Registry::)?(?:[\\/]{2}[^\\/]+[\\/])?(?:HKLM|HKEY_LOCAL_MACHINE):?((?:[\\/].*)|(?:sam|security)(?:[\\/].*)?)$/i;
const ipconfigRead=new Set(['/all','/allcompartments','/displaydns','/showclassid','/?']);
const dismRead=new Set(['/online','/cleanup-image','/checkhealth','/scanhealth']);
const diskCommands=new Set(['format','format-volume','diskpart','clear-disk','initialize-disk','remove-partition','bcdedit','bootrec']);
const registryWriters=new Set(['set-itemproperty','new-itemproperty','remove-itemproperty']);
const serviceWriters=new Set(['start-service','stop-service','restart-service','set-service','new-service','remove-service']);
const packageInstalls: Record<string,RegExp>={
  npm:/^(?:install|i|ci|add|uninstall|update)$/,pnpm:/^(?:install|i|add)$/,yarn:/^(?:install|add)$/,bun:/^(?:install|add)$/,
  pip:/^install$/,pip3:/^install$/,uv:/^install$/,conda:/^install$/,cargo:/^(?:install|add)$/,
  winget:/^(?:install|upgrade)$/,choco:/^(?:install|upgrade)$/,scoop:/^install$/,
};
const webContent=/(?:\b(?:iwr|invoke-webrequest|irm|invoke-restmethod|curl|wget|webclient|downloadstring)\b|https?:\/\/)/i;
const localModel=/(?:vllm|llama|qwen|frost|ollama|gguf)/i;
const gitBranchChange=/^(?:-[a-z]*[dDmMcC][a-z]*|--(?:delete|move|copy|edit-description|set-upstream-to|unset-upstream|create-reflog)(?:=|$))/;
const gitBranchList=/^(?:-[avr]*[ar][avr]*|--(?:list|all|remotes|contains|no-contains|merged|no-merged|points-at|show-current)(?:=.*)?)$/;
const commandUnknown=()=>decision('L2','command-unknown','無法確認指令的用途，需要再判讀。',true);
const networkCode=()=>decision('L3','command-rce','指令會執行來自網路的程式碼。');

function shellBody(command: string,args: string[]): string|undefined {
  const flags=command==='cmd'?/^\/[ck]$/i:['pwsh','powershell'].includes(command)?/^-(?:c|command|commandwithargs)$/i
    :['sh','bash','zsh'].includes(command)?/^-[a-z]*c[a-z]*$/i:undefined;
  const index=flags?args.findIndex(arg=>flags.test(arg)):-1;
  return index<0?undefined:args.slice(index+1).join(' ');
}

function gitInvocation(args: string[]){
  let index=0;
  while(args[index]?.startsWith('-')){
    const flag=args[index++];
    if(flag==='-C'||flag==='-c'||flag==='--git-dir'||flag==='--work-tree'||flag==='--namespace')index++;
  }
  return {sub:args[index]?.toLowerCase(),args:args.slice(index+1),global:args.slice(0,index)};
}

function changesBranch(args: string[]): boolean {
  if(args.some(arg=>gitBranchChange.test(arg)))return true;
  if(args.some(arg=>gitBranchList.test(arg)))return false;
  return args.some((arg,index)=>!arg.startsWith('-')&&!['--sort','--format'].includes(args[index-1]??''));
}

function optionValues(args: string[],flags: RegExp): string[] {
  return args.flatMap((arg,index)=>{
    const option=arg.match(flags);
    return option?[option[1]??args[index+1]??'']:[];
  });
}

function dockerNetworks(args: string[]): string[] {
  const withValue=/^(?:--(?:network|net|name|gpus|runtime|mount|volume|env|env-file|publish|entrypoint|workdir|user|memory|cpus|shm-size|label|hostname|add-host|device|platform|restart|pull)|-[vpewulm])$/;
  let index=0;
  for(;args[index]?.startsWith('-')&&args[index]!=='--';index++){
    if(withValue.test(args[index]!))index++;
  }
  return optionValues(args.slice(0,index),/^--(?:network|net)(?:=(.*))?$/);
}

function classifySegment(segment: Segment,scope: ReturnType<typeof pathPolicy>,bases: readonly string[]): PermissionDecision {
  const [entry,...args]=segment.words,command=exe(entry);
  const lower=args.map(arg=>arg.toLowerCase()),first=lower[0]??'',second=lower[1]??'';
  const git=command==='git'?gitInvocation(args):undefined;
  // Assignments, PowerShell parameter values and ordinary path arguments can all name a file.
  function paths(word: string){
    const input=word.replace(/^(?:\$\{HOME\}|\$HOME|%USERPROFILE%|\$env:(?:USERPROFILE|HOME))(?=[\\/]|$)/i,'~');
    if(/^(?:https?|ssh|git):\/\//i.test(input))return [];
    return bases.flatMap(cwd=>{
      const views=scope.views(input,cwd);
      return views?pathList(views):[];
    });
  }
  const argumentPath=(word: string)=>word.replace(/^(?:[^=/\\]+?=|-[a-z][\w-]*:)/i,'');
  if([...segment.words,...segment.redirects].some(word=>{
    const value=argumentPath(word);
    return paths(word).some(scope.credential)||(word!==value&&paths(value).some(scope.credential))||
      word.split(/['"(),=]/).some(fragment=>fragment!==word&&fragment!==value&&paths(fragment).some(scope.credential));
  }))
    return decision('L3','command-credential','指令會存取憑證或主機禁止存取的路徑。');

  if(scope.platform==='win32'&&args.some(word=>{
    const path=registryHive.exec(argumentPath(word).replace(/^[‘’“”]|[‘’“”]$/g,''))?.[1];
    return path!==undefined&&/^\\(?:sam|security)(?:\\|$)/i.test(win32.normalize('\\'+path.replace(/^[\\/]+/,'')));
  }))return decision('L3','command-credential','指令會存取受保護的系統登錄。');

  if(diskCommands.has(command)||(command==='vssadmin'&&first==='delete')||(command==='cipher'&&lower.some(arg=>/^\/w(?::|$)/.test(arg))))
    return decision('L3','command-system-destructive','指令可能破壞磁碟、開機資料或系統備份。');

  if(removers.has(command)&&lower.some(arg=>/^(?:--recursive|\/s|\/q|-[a-z]*r[a-z]*|[-/]recurse)$/i.test(arg))&&
    args.some(word=>paths(argumentPath(word).replace(/[\\/]+\*+(?:\.\*+)*$/,'/')).some(file=>
      file==='/'||/^[a-z]:\/$/i.test(file)||scope.homes.includes(file)||scope.protectedWrite(file))))
    return decision('L3','command-system-destructive','指令會遞迴刪除整個磁碟、家目錄或受保護資料。');

  if((command==='set-mppreference'&&lower.some(arg=>arg.startsWith('-disable')))||
    ((command==='stop-service'||(command==='sc'&&first==='stop'))&&lower.some(arg=>/^(?:-name:)?windefend$/.test(arg)))||
    (command==='netsh'&&first==='advfirewall'&&/\bstate off\b/.test(lower.join(' ')))||
    (command==='set-netfirewallprofile'&&/-enabled(?::| )\$?false\b/.test(lower.join(' ')))||
    (command==='ufw'&&first==='disable'))
    return decision('L3','command-security-disabled','指令會停用防毒或防火牆。');

  if(['pwsh','powershell'].includes(command)&&lower.some(arg=>/^-(?:e|en|enc|encodedcommand)(?::|$)/.test(arg)))
    return networkCode();

  if(git?.sub==='push'){
    const forced=git.args.some(arg=>/^--force(?:-with-lease|-if-includes)?(?:=|$)|^-[a-z]*f[a-z]*$/i.test(arg));
    const main=git.args.some(arg=>/^(?:(?:[^:]+:)?(?:refs\/heads\/)?(?:main|master)|--all|--branches)$/i.test(arg));
    if((forced&&main)||git.args.some(arg=>/^\+(?:[^:]+:)?(?:refs\/heads\/)?(?:main|master)$/i.test(arg)))
      return decision('L3','command-force-main','指令會強制推送到 main 或 master。');
  }

  if(command==='docker'&&first==='run'&&args.some(arg=>localModel.test(arg))){
    const networks=dockerNetworks(args.slice(1));
    if(!networks.length||!networks.every(network=>network==='none'||/(?:^|[-_])internal$/i.test(network)))
      return decision('L3','command-local-model-network','本機模型容器必須使用隔離網路。');
    return decision('L2','command-local-model-docker','需要確認本機模型容器的網路隔離。',true);
  }

  const destinations=[...segment.redirects];
  if(fileWriters.has(command)){
    const named=optionValues(args,/^-(?:literalpath|filepath|path)(?::(.*))?$/i);
    destinations.push(...(named.length?named:args.slice(0,1)));
  }
  if(fileTransfers.has(command)){
    const named=optionValues(args,/^-destination(?::(.*))?$/i);
    destinations.push(...(named.length?named:args.slice(-1)));
  }
  if(fileCreators.has(command)||removers.has(command))destinations.push(...args.filter(arg=>!arg.startsWith('-')),
    ...optionValues(args,/^-(?:path|literalpath)(?::(.*))?$/i));
  if(git?.sub==='diff')destinations.push(...optionValues(git.args,/^--output(?:=(.*))?$/));
  if(command==='curl')destinations.push(...optionValues(args,/^(?:-o|--output)(?:=(.*))?$/));
  if(command==='wget')destinations.push(...optionValues(args,/^(?:-O|--output-document)(?:=(.*))?$/));
  if(fetchers.has(command))destinations.push(...optionValues(args,/^-outfile(?::(.*))?$/i));
  if(destinations.some(word=>paths(word).some(scope.protectedWrite)))
    return decision('L3','command-protected-write','指令會寫入系統、Mira 或 Git 的受保護路徑。');
  if(segment.redirects.length||fileWriters.has(command)||fileTransfers.has(command)||fileCreators.has(command)||
    (git?.sub==='diff'&&destinations.length))
    return decision('L2','command-file-write','指令會把內容寫入檔案。');

  if(Object.hasOwn(packageInstalls,command)&&packageInstalls[command]!.test(first)||
    (['python','python3','py'].includes(command)&&first==='-m'&&second==='pip'&&lower[2]==='install')||
    (command==='uv'&&first==='pip'&&second==='install'))
    return decision('L2','command-install','指令會安裝或變更套件。');
  if(fetchers.has(command)||(git?.sub&&['clone','fetch','pull'].includes(git.sub)))
    return decision('L2','command-network','指令會連線取得外部資料。');
  if(removers.has(command))return decision('L2','command-delete','指令會刪除檔案或目錄。');
  if(git?.sub==='push'||(git?.sub==='branch'&&changesBranch(git.args)))
    return decision('L2','command-git-change','指令會推送 Git 內容或變更分支。');
  if(registryWriters.has(command)||(command==='reg'&&['add','delete','import','restore','copy'].includes(first)))
    return decision('L2','command-registry','指令會變更系統登錄。');
  if(serviceWriters.has(command)||(command==='sc'&&['config','create','delete','start','stop'].includes(first))||
    (command==='net'&&['start','stop'].includes(first)))
    return decision('L2','command-service','指令會變更系統服務。');

  const safeGit=git?.sub&&['status','diff','log','show','branch','add','commit'].includes(git.sub)&&
    !git.global.some(arg=>arg==='-c'||arg.startsWith('--config-env'))&&
    !git.args.some(arg=>/^--(?:exec|ext-diff|output)(?:=|$)/.test(arg));
  // Regex checks avoid production-boundary false positives on flag string literals.
  const safeNode=command==='node'&&(
    (args.length===1&&['-v','--version'].includes(first))||/^--(?:check|test)$/.test(first)||(first==='--experimental-strip-types'&&/^--test$/.test(second)))&&
    !args.some(arg=>/^(?:-[er]|--(?:eval|require|import|loader|experimental-loader))(?:=|$)/.test(arg));
  const diagnostic=(command==='sc'&&['query','qc','queryex'].includes(first))||
    (command==='pnputil'&&/^[-/]enum-(?:devices|drivers)$/.test(first))||
    (command==='reg'&&first==='query')||
    (command==='dism'&&lower.includes('/online')&&lower.includes('/cleanup-image')&&
      lower.some(arg=>arg==='/checkhealth'||arg==='/scanhealth')&&lower.every(arg=>dismRead.has(arg)));
  const allowed=(readers.has(command)&&!args.some(arg=>/^--(?:pre|pre-glob)(?:=|$)/.test(arg))&&
    (command!=='ipconfig'||lower.every(arg=>!/^[-/]/.test(arg)||ipconfigRead.has(arg))))||diagnostic||safeGit||safeNode||
    (command==='npm'&&(first==='test'||(first==='run'&&/^(?:typecheck|test(?::.+)?|build|lint|check)$/.test(second))))||
    command==='tsc'||(command==='npx'&&first==='tsc')||
    (command==='cargo'&&['check','test','build','clippy'].includes(first))||
    (['python','py'].includes(command)&&first==='-m'&&['pytest','unittest'].includes(second));
  return allowed?decision('L1','command-allowed','指令屬於允許的查詢、測試、建置或 Git 操作。'):commandUnknown();
}

export function classifyCommand(command: string,cwd: string,policy: PermissionPolicy={}): PermissionDecision {
  if(!pathText(command))return decision('L3','invalid-command','指令為空或含有無效字元。');
  const scope=pathPolicy(policy),windows=scope.platform==='win32';
  const origin=scope.views(cwd);
  if(!origin?.real)return invalidPath();
  const bases=pathList(origin);
  const tiers: Tier[]=['L0','L1','L2','L3'];
  let best: PermissionDecision|undefined,dynamic=false;
  const scripts=[{text:command,bases}];
  for(const {text,bases} of scripts){
    const activeBases=[...bases];
    let pipeFromWeb=false,sawWebFetch=false;
    for(const segment of splitCommand(text,windows)){
      const [entry,...args]=segment.words,command=exe(entry);
      const segmentFetchesWeb=fetchers.has(command)||segment.words.some(word=>fetchers.has(exe(word))||webContent.test(word));
      const evaluatesExpression=expressionEvaluators.has(command)||
        (segment.dynamic&&segment.words.some(word=>expressionEvaluators.has(exe(word))));
      const receivesWebCode=pipeFromWeb&&(interpreters.has(command)||
        (['env','command'].includes(command)&&args.some(word=>interpreters.has(exe(word)))));
      if(receivesWebCode||(evaluatesExpression&&(sawWebFetch||segmentFetchesWeb)))return networkCode();
      pipeFromWeb=segment.pipe&&(pipeFromWeb||segmentFetchesWeb);
      sawWebFetch||=segmentFetchesWeb;
      const result=classifySegment(segment,scope,activeBases);
      if(result.tier==='L3')return result;
      if(!best||tiers.indexOf(result.tier)>tiers.indexOf(best.tier)||
        (result.tier===best.tier&&result.needsJudge&&!best.needsJudge))best=result;
      const body=shellBody(command,args);
      for(const child of [...segment.substitutions,...(body!==undefined?[body]:[])])
        scripts.push({text:child,bases:[...activeBases]});
      dynamic||=segment.dynamic||body!==undefined;
      if(['cd','set-location'].includes(command)&&args.length){
        const changed=scope.views(args.at(-1)!,activeBases[0]);
        if(changed?.real&&changed.real!==activeBases[0])activeBases.unshift(...pathList(changed));
      }
    }
  }
  const result=dynamic?decision('L2','command-shell-dynamic','指令會展開子指令或交由另一層 shell 執行，需要再判讀。',true)
    :best??commandUnknown();
  return policy.mainIsLocal&&result.tier==='L2'?{...result,needsJudge:true}:result;
}
