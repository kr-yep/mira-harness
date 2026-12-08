// Qualification only: bind installed bytes, not merely lockfile versions.
import {createHash} from 'node:crypto';
import {openSync,closeSync,readSync,fstatSync,lstatSync,readFileSync,readdirSync,realpathSync,existsSync} from 'node:fs';
import {join,resolve,isAbsolute,dirname} from 'node:path';

export function installedInputs(roots){
  const files=[];
  let buffer;
  const visit=(label,file)=>{
    const before=lstatSync(file,{bigint:true});
    if(before.isSymbolicLink())throw Error('qualification-external-link:'+label);
    if(before.isDirectory()){
      for(const child of readdirSync(file).sort())visit(label+'/'+child,join(file,child));
      return;
    }
    if(!before.isFile())throw Error('qualification-external-kind:'+label);
    const fd=openSync(file,'r'),hash=createHash('sha256');
    buffer??=Buffer.allocUnsafe(1024*1024);
    let count=0;
    try{
      for(;;){const n=readSync(fd,buffer,0,buffer.length,null);if(!n)break;count+=n;hash.update(buffer.subarray(0,n));}
      const after=fstatSync(fd,{bigint:true}),named=lstatSync(file,{bigint:true});
      for(const key of ['dev','ino','size','mtimeNs','ctimeNs'])
        if(before[key]!==after[key]||before[key]!==named[key])throw Error('qualification-external-changed:'+label);
      if(BigInt(count)!==before.size)throw Error('qualification-external-size:'+label);
    }finally{closeSync(fd);}
    files.push({path:label,location:realpathSync(file),bytes:count,sha256:hash.digest('hex')});
  };
  const labels=new Set();
  for(const root of roots){
    if(!root.label||labels.has(root.label)||!isAbsolute(root.path))throw Error('qualification-external-root');
    labels.add(root.label);visit(root.label,root.path);
  }
  return files;
}

/** Default DEV root for document tests: the nearest ancestor of the repository that holds the PDF tool. A fixed
 * "../../.." only worked through the removed Documents/work alias (the repository now sits at DEV/work/<name>). */
export function defaultDevRoot(root){
  for(let dir=resolve(root);;){
    if(existsSync(join(dir,'projects/tools/pdf-markdown')))return dir;
    const up=dirname(dir);if(up===dir)return resolve(root,'../../..');dir=up;
  }
}

export function documentRunnerEnvironment(root,devRoot){
  const dev=resolve(devRoot||defaultDevRoot(root));
  return {tool:resolve(dev,'projects/tools/pdf-markdown'),script:resolve(root,'scripts/document'),
    previous:resolve(dev,'work/mira-pdf-capability/pipeline-integration/real-pages-two-three/request.json'),
    pythonBase:process.env.MIRA_PYTHON_BASE??''};
}

/** Closure used by qualify-main's fixed suite, including its Windows runner fixture.
 * The actual installed trees are observed; a version string alone never substitutes.
 */
export function qualificationExternalRoots(root,devRoot,platform=process.platform){
  const roots=[{label:'node_modules',path:resolve(root,'node_modules')}];
  if(platform!=='win32')return {roots,complete:false,gaps:['Windows document runner is not qualified on this platform']};
  if(!devRoot)return {roots,complete:false,gaps:['MIRA_TEST_DEV_ROOT is required for the external Windows/Python inputs']};
  const {tool,previous:request,pythonBase}=documentRunnerEnvironment(root,devRoot),venv=join(tool,'.venv');
  const cfg=readFileSync(join(venv,'pyvenv.cfg'),'utf8');
  const home=cfg.match(/^home\s*=\s*(.+)$/m)?.[1]?.trim();
  if(!home||!isAbsolute(home)||!/include-system-site-packages\s*=\s*false/i.test(cfg))throw Error('qualification-python-closure-unbounded');
  // Existing runner test pins this interpreter. Resolve mismatches rather than silently
  // qualifying a different environment from the test's actual executable.
  if(realpathSync(join(home,'python.exe')).toLowerCase()!==realpathSync(pythonBase).toLowerCase())throw Error('qualification-python-runner-mismatch');
  roots.push({label:'pdf-venv',path:venv},{label:'python-base',path:home},
    {label:'pdf-converter',path:join(tool,'convert_pdf.py')},{label:'pdf-lock',path:join(tool,'requirements-lock.txt')},
    {label:'document-runner-request',path:request});
  const cache=JSON.parse(readFileSync(request,'utf8')).cache;
  if(!Array.isArray(cache?.files)||!cache.files.length)throw Error('qualification-document-cache-missing');
  cache.files.forEach((entry,i)=>{
    if(!isAbsolute(entry.resolved??'')||realpathSync(entry.path)!==realpathSync(entry.resolved))throw Error('qualification-cache-target-mismatch');
    roots.push({label:'document-cache-'+i,path:entry.resolved});
  });
  return {roots,complete:true,gaps:[]};
}
