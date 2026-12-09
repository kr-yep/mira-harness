import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {PassThrough} from 'node:stream';
import {createModels,fauxProvider} from '@earendil-works/pi-ai';
import {fetchImageToWorkspace,validateImageFetchConfig,validateImageFilename} from '../src/runtime/web/image-fetch.ts';
import {handleImageFetchMcpRequest,parseImageFetchCliArgs} from '../scripts/image-fetch-mcp.mjs';
import {LocalMcpClient} from '../src/runtime/mcp/mcp-client.ts';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';

const PNG_BYTES=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d]);
const JPEG_BYTES=Buffer.from([0xff,0xd8,0xff,0xe0,0x00,0x10]);
const GIF_BYTES=Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP_BYTES=Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 ', 'latin1');

const publicLookup=async()=>[{address:'93.184.216.34',family:4}];

function mockRequest(handler){
  const calls=[];
  const request=(url,options,onResponse)=>{
    calls.push({url:url.href,options});
    const req=new EventEmitter();
    req.end=()=>{
      queueMicrotask(()=>{
        if(options.signal?.aborted){req.emit('error',Error('aborted'));return;}
        const spec=handler(url,options);
        if(spec.error){req.emit('error',spec.error);return;}
        const res=new PassThrough();
        res.statusCode=spec.status??200;
        res.headers=spec.headers??{};
        onResponse(res);
        if(spec.chunks){
          for(const chunk of spec.chunks)res.write(chunk);
          res.end();
        }else if(spec.body!==undefined){
          res.end(spec.body);
        }else{
          res.end();
        }
      });
    };
    return req;
  };
  return {request,calls};
}

function makeWorkspace(t){
  const dir=mkdtempSync(join(tmpdir(),'mira-image-fetch-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ws=join(dir,'workspace');
  mkdirSync(join(ws,'documents'),{recursive:true});
  return {dir,ws};
}

test('validateImageFetchConfig and validateImageFilename enforce domain and path rules',()=>{
  assert.equal(validateImageFetchConfig(undefined),undefined);
  assert.equal(validateImageFetchConfig({enabled:false,allowedDomains:['upload.wikimedia.org']}),undefined);
  const cfg=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org']});
  assert.deepEqual(cfg,{
    enabled:true,
    allowedDomains:['upload.wikimedia.org'],
    outputDir:'documents/images',
    maxBytes:5*1024*1024,
    timeoutMs:15000,
  });

  for(const bad of [
    {},
    {enabled:true,allowedDomains:[]},
    {enabled:true,allowedDomains:['127.0.0.1']},
    {enabled:true,allowedDomains:['upload.wikimedia.org'],outputDir:'../outside'},
    {enabled:true,allowedDomains:['upload.wikimedia.org'],outputDir:'/abs/dir'},
    {enabled:true,allowedDomains:['upload.wikimedia.org'],maxBytes:100},
    {enabled:true,allowedDomains:['upload.wikimedia.org'],timeoutMs:100},
  ]){
    assert.throws(()=>validateImageFetchConfig(bad),/invalid-image-fetch-config/);
  }

  assert.deepEqual(validateImageFilename('mascot.png'),{filename:'mascot.png',ext:'.png'});
  assert.deepEqual(validateImageFilename('photo.JPG'),{filename:'photo.JPG',ext:'.jpg'});
  for(const bad of ['','../x.png','a/b.png','a\\b.png','.hidden.png','CON.png','bad~1.png','x.png ']){
    assert.throws(()=>validateImageFilename(bad),/image-invalid-filename/);
  }
  for(const badExt of ['script.svg','page.html','file.exe','note.md']){
    assert.throws(()=>validateImageFilename(badExt),/image-unsupported-extension/);
  }
});

test('fetchImageToWorkspace downloads valid PNG/JPEG/GIF/WebP into outputDir with pinned GET',async t=>{
  const {ws}=makeWorkspace(t);
  const cfg=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org','i.pximg.net']});
  for(const [filename,mime,body] of [
    ['demo.png','image/png',PNG_BYTES],
    ['art.jpg','image/jpg; charset=binary',JPEG_BYTES],
    ['anim.gif','image/gif',GIF_BYTES],
    ['pic.webp','image/webp',WEBP_BYTES],
  ]){
    const {request,calls}=mockRequest(()=>({status:200,headers:{'content-type':mime},body}));
    const out=await fetchImageToWorkspace(
      {url:`https://upload.wikimedia.org/img/${filename}`,filename},
      cfg,ws,{lookup:publicLookup,request},
    );
    assert.equal(out.path,`documents/images/${filename}`);
    assert.equal(out.size,body.length);
    assert.equal(out.mime,mime.startsWith('image/jpg')?'image/jpeg':mime);
    assert.deepEqual(readFileSync(join(ws,'documents','images',filename)),body);
    assert.equal(calls[0].options.method,'GET');
    assert.equal(calls[0].options.agent,false);
  }
});

test('fetchImageToWorkspace rejects disallowed domains, private IPs, and disallowed redirects',async t=>{
  const {ws}=makeWorkspace(t);
  const cfg=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org']});

  const {request}=mockRequest(()=>({status:200,headers:{'content-type':'image/png'},body:PNG_BYTES}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://example.com/a.png',filename:'a.png'},cfg,ws,{lookup:publicLookup,request}),
    /image-domain-not-allowed/,
  );
  await assert.rejects(
    fetchImageToWorkspace({url:'http://127.0.0.1/a.png',filename:'a.png'},cfg,ws,{lookup:publicLookup,request}),
    /web-url-not-public/,
  );
  await assert.rejects(
    fetchImageToWorkspace(
      {url:'https://upload.wikimedia.org/a.png',filename:'a.png'},
      cfg,ws,{lookup:async()=>[{address:'10.0.0.1',family:4}],request},
    ),
    /web-url-dns-not-public/,
  );

  const redirectMock=mockRequest(()=>({status:302,headers:{location:'https://example.com/evil.png'}}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/a.png',filename:'a.png'},cfg,ws,{lookup:publicLookup,request:redirectMock.request}),
    /image-domain-not-allowed/,
  );
  assert.equal(existsSync(join(ws,'documents','images','a.png')),false);
});

test('fetchImageToWorkspace enforces maxBytes, MIME, extension match, magic bytes, and no overwrite',async t=>{
  const {ws}=makeWorkspace(t);
  const cfg=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org'],maxBytes:1024});

  const tooBigHeader=mockRequest(()=>({status:200,headers:{'content-type':'image/png','content-length':'2048'},body:PNG_BYTES}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/big1.png',filename:'big1.png'},cfg,ws,{lookup:publicLookup,request:tooBigHeader.request}),
    /image-too-large/,
  );

  const tooBigStream=mockRequest(()=>({status:200,headers:{'content-type':'image/png'},chunks:[PNG_BYTES,Buffer.alloc(1020)]}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/big2.png',filename:'big2.png'},cfg,ws,{lookup:publicLookup,request:tooBigStream.request}),
    /image-too-large/,
  );

  const htmlResp=mockRequest(()=>({status:200,headers:{'content-type':'text/html'},body:Buffer.from('<html></html>')}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/page.png',filename:'page.png'},cfg,ws,{lookup:publicLookup,request:htmlResp.request}),
    /image-unsupported-content-type/,
  );

  const mismatch=mockRequest(()=>({status:200,headers:{'content-type':'image/jpeg'},body:JPEG_BYTES}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/notpng.png',filename:'notpng.png'},cfg,ws,{lookup:publicLookup,request:mismatch.request}),
    /image-extension-mismatch/,
  );

  const forged=mockRequest(()=>({status:200,headers:{'content-type':'image/png'},body:Buffer.from('not-a-real-png')}));
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/forged.png',filename:'forged.png'},cfg,ws,{lookup:publicLookup,request:forged.request}),
    /image-invalid-bytes/,
  );

  const valid=mockRequest(()=>({status:200,headers:{'content-type':'image/png'},body:PNG_BYTES}));
  await fetchImageToWorkspace({url:'https://upload.wikimedia.org/ok.png',filename:'ok.png'},cfg,ws,{lookup:publicLookup,request:valid.request});
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/ok.png',filename:'ok.png'},cfg,ws,{lookup:publicLookup,request:valid.request}),
    /image-file-exists/,
  );

  const slowCfg=validateImageFetchConfig({enabled:true,allowedDomains:['upload.wikimedia.org'],timeoutMs:1000});
  const stalled=mockRequest(()=>({error:Object.assign(Error('aborted'),{name:'AbortError'})}));
  const ac=new AbortController();
  ac.abort();
  await assert.rejects(
    fetchImageToWorkspace({url:'https://upload.wikimedia.org/slow.png',filename:'slow.png'},slowCfg,ws,{lookup:publicLookup,request:stalled.request,signal:ac.signal}),
    /image-aborted|image-timeout/,
  );
});

test('image-fetch-mcp handles JSON-RPC and LocalMcpClient stdio end-to-end',async t=>{
  const {ws}=makeWorkspace(t);
  const parsed=parseImageFetchCliArgs([
    '--workspace-root',ws,
    '--output-dir','documents/images',
    '--allow-domain','upload.wikimedia.org',
    '--max-bytes','5242880',
    '--timeout-ms','15000',
  ]);
  const list=await handleImageFetchMcpRequest({jsonrpc:'2.0',id:1,method:'tools/list'},parsed);
  assert.deepEqual(list.result.tools.map(tool=>tool.name),['fetch_image']);

  const okCall=await handleImageFetchMcpRequest(
    {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'fetch_image',arguments:{url:'https://upload.wikimedia.org/a.png',filename:'a.png'}}},
    {...parsed,fetchImage:async input=>({path:`documents/images/${input.filename}`,size:12,mime:'image/png'})},
  );
  assert.equal(okCall.result.isError,false);
  assert.deepEqual(JSON.parse(okCall.result.content[0].text),{path:'documents/images/a.png',size:12,mime:'image/png'});

  const client=new LocalMcpClient({
    id:'image_fetch',
    command:process.execPath,
    args:[
      '--experimental-strip-types',
      resolve('scripts/image-fetch-mcp.mjs'),
      '--workspace-root',ws,
      '--output-dir','documents/images',
      '--allow-domain','upload.wikimedia.org',
    ],
    timeoutMs:5000,
  });
  try{
    const tools=await client.connect();
    assert.deepEqual(tools.map(tool=>tool.name),['fetch_image']);
    const badDomain=await client.callTool('fetch_image',{url:'https://example.com/test.png',filename:'test.png'});
    assert.equal(badDomain.isError,true);
    assert.match(badDomain.text,/image-domain-not-allowed/);
    const badPath=await client.callTool('fetch_image',{url:'https://upload.wikimedia.org/test.png',filename:'../escape.png'});
    assert.equal(badPath.isError,true);
    assert.match(badPath.text,/image-invalid-filename/);
  }finally{
    await client.close();
  }
});

test('loadMainHost registers host-generated image_fetch MCP server and rejects non-writable outputDir',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-main-host-img-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ws=join(dir,'ws');
  mkdirSync(join(ws,'documents'),{recursive:true});
  writeFileSync(join(ws,'README.md'),'hi\n');
  writeFileSync(join(ws,'documents','notes.md'),'notes\n');
  const baseConfig={
    directory:join(dir,'state'),
    workId:'test-img',
    piCli:'unused.js',
    sources:[],
    grant:{id:'g1',provider:'openai-codex',model:'gpt-6-sol',maxCalls:100,expiresAt:Date.now()+60000},
    workspace:{
      root:ws,
      files:['README.md','documents/notes.md'],
      writablePaths:['documents/notes.md'],
      execution:'trusted-local',
      filePolicy:{readableRoots:['documents'],writableRoots:['documents'],allowedExtensions:['.md'],excludedPaths:[],maxFiles:64},
      checks:[{id:'noop',description:'noop',executable:process.execPath,args:['-e',''],timeoutMs:5000}],
    },
    imageFetch:{enabled:true,allowedDomains:['upload.wikimedia.org'],outputDir:'documents/images',maxBytes:5242880,timeoutMs:15000},
  };
  const cfgPath=join(dir,'host.json');
  writeFileSync(cfgPath,JSON.stringify(baseConfig));
  const loaded=await loadMainHost(cfgPath);
  const srv=loaded.options.mcpServers?.find(s=>s.id==='image_fetch');
  assert.ok(srv,'image_fetch MCP server should be attached');
  assert.equal(srv.readOnly,undefined);
  assert.ok(srv.args.includes('--allow-domain')&&srv.args.includes('upload.wikimedia.org'));

  await loaded.options.providerUsage?.close?.();
  writeFileSync(cfgPath,JSON.stringify({...baseConfig,imageFetch:{enabled:true,allowedDomains:['upload.wikimedia.org'],outputDir:'inbox/images'}}));
  await assert.rejects(loadMainHost(cfgPath),/image-fetch-output-dir-not-writable/);
});

test('GET /api/workspace-image serves verified workspace images behind session auth and rejects invalid paths or forged bytes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-web-img-'));
  const ws=join(dir,'ws');
  mkdirSync(join(ws,'documents','images'),{recursive:true});
  writeFileSync(join(ws,'documents','notes.md'),'hello\n');
  writeFileSync(join(ws,'documents','images','demo.png'),PNG_BYTES);
  writeFileSync(join(ws,'documents','images','forged.png'),Buffer.from('not-a-png'));

  const accessCode=randomBytes(32).toString('base64url');
  const faux=fauxProvider({api:'web-img-test',tokensPerSecond:0});
  const models=createModels();models.setProvider(faux.provider);
  const service=new MainService({
    inboxFile:join(dir,'service.sqlite'),
    openWork:()=>openMain({
      directory:join(dir,'main'),
      workId:'work',
      models,
      authorize:async()=>({apiKey:'test'}),
      sources:[],
      grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10},
      workspace:{
        root:ws,
        files:['documents/notes.md'],
        writablePaths:['documents/notes.md'],
        execution:'trusted-local',
        checks:[{id:'noop',description:'noop',executable:process.execPath,args:['-e',''],timeoutMs:5000}],
      },
    }),
  });
  const web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0});
  t.after(async()=>{await web.close();await service.close();rmSync(dir,{recursive:true,force:true});});

  const unauth=await fetch(`${web.localOrigin}/api/workspace-image?path=documents/images/demo.png`);
  assert.equal(unauth.status,401);

  const login=await fetch(`${web.localOrigin}/api/login`,{
    method:'POST',
    headers:{Origin:web.origin,'Content-Type':'application/json'},
    body:JSON.stringify({code:accessCode}),
  });
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];

  const ok=await fetch(`${web.localOrigin}/api/workspace-image?path=${encodeURIComponent('documents/images/demo.png')}`,{headers:{Cookie:cookie}});
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get('content-type'),'image/png');
  assert.equal(ok.headers.get('x-content-type-options'),'nosniff');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()),PNG_BYTES);

  for(const [badPath,expectedStatus] of [
    ['../escape.png',400],
    ['documents/notes.md',400],
    ['documents/images/forged.png',400],
    ['documents/images/missing.png',404],
  ]){
    const res=await fetch(`${web.localOrigin}/api/workspace-image?path=${encodeURIComponent(badPath)}`,{headers:{Cookie:cookie}});
    assert.equal(res.status,expectedStatus,badPath);
  }
});
