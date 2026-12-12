import {Lexer} from './marked.js';
import {createMarkdownRenderer} from './markdown.js';
import {createInputFiles, matchesAttachmentReceipt} from './input-files.js';
// Keep the one-use launch credential only in memory and remove it before any API request.
let launchTicket;
if(typeof location!=='undefined'&&location.hash.startsWith('#launch=')){
  launchTicket=new URLSearchParams(location.hash.slice(1)).get('launch')??'';
  history.replaceState(history.state,'',location.pathname+location.search);
}
const renderMarkdown=createMarkdownRenderer(Lexer,{resolveWorkspaceImage:path=>apiUrl('workspace-image?path='+encodeURIComponent(path))});
const $=id=>document.getElementById(id);
const privateNetwork=document.documentElement?.dataset.accessMode==='private-network';
if(privateNetwork){$('logout').hidden=true;$('logout-help').textContent='這台裝置經私人網路連線，不需要配對碼，也不用登出。';}
let presentation={resizeComposer(){},closeNavigation(){},resetNavigation(){},isOpen:()=>false,mobile:()=>false};
let csrf='',current,events,storageKey='',pending,busy=false,sessionEpoch=0;
let privateRetries=0,privateRetry,wasConnected=false;
let memoryOpen=false,memoryRequest=0,detailRequest=0,memoryPage;
let topicsOpen=false,topicsRequest=0,topicDetailRequest=0,topicsPage,topicsSearch;
let settingsOpen=false;const onSidePage=()=>memoryOpen||topicsOpen||settingsOpen;
let renderOwner,renderedOrder=[];
const renderedTurns=new Map();
let quotaRefreshing=false;
let outputEpoch=0,outputRequest=0,outputRenderKey='',outputReadEpoch=0,readEpoch=0;
let selectedConversation='',switching=false,catalogRequest=0,nextConversationPage=null;
let conversationSearchTimer;
let searchSourceCursor,searchMatchRequest=0,searchUnavailable=0;
let projectLoading;
let projectsEnabled=false,projectRequest=0,creatingConversation=false,actionBusy=0;
let rerunOf,branchView,branchViewEpoch=0;
let trashView=false,projectCatalog=[],projectSelectionMade=false;
const conversations=new Map();
const items=new Map(),labels={queued:'排隊中',running:'執行中',answered:'已回覆',blocked:'需要處理',routed:'已轉交到專案'};
const errors={'input-contains-nul':'訊息裡有無法保存的特殊字元，請刪掉後再送出。','invalid-conversation-title':'請輸入 1–120 字的對話名稱，不含換行。','conversation-title-changed':'名稱已在另一個頁面更改，請重新開啟改名選單。','conversation-work-active':'這段對話仍有工作執行中，請先停止並確認結果後再移到垃圾桶。','conversation-trashed':'這段對話已在垃圾桶，請先還原再繼續。','login-required':'請重新登入。','invalid-access-code':'配對碼不正確。','login-rate-limited':'嘗試次數太多，請稍後再登入。',
  'input-files-not-enabled':'目前還不能加入檔案，所以這次沒有單獨送出文字。',
  'stale-service-revision':'目標剛更正過。請先看最新紀錄，再決定要送出什麼。','inbox-request-conflict':'這次重試的內容和已保存的不一樣，請先查看紀錄。',
  'host-operation-failed':'暫時無法完成；已保存的訊息仍保留。','input-too-large':'訊息太長，請縮短後送出。',
  'memory-disabled':'這段對話沒有開啟記憶功能。','memory-not-in-scope':'找不到這則記憶，可能已經刪掉了。',
  'memory-view-changed':'記憶已更新，請重新搜尋以載入最新清單。','invalid-memory-query':'搜尋文字太長或頁碼無效。',
  'stale-memory-version':'找不到這個舊版本。','memory-edit-stale':'這則記憶剛被改過，請重新打開再改。',
  'memory-edit-while-running':'Mira 正在回覆，等她說完再改記憶。','invalid-memory-edit':'標題或內容太長，或是空的。','memory-edit-sensitive':'記憶裡不能放密碼、卡號或身分證字號，請拿掉後再存。'};
Object.assign(errors,{'topic-view-changed':'主題已更新，請重新搜尋。','invalid-topic-query':'搜尋文字或頁碼無效。',
  'conversation-topic-source-unavailable':'這段來源已更正或撤回，請重新搜尋。','topics-disabled':'目前還沒有主題分類。'});
Object.assign(errors,{
  'branch-source-unsettled':'原本的工作還有沒做完或結果不確定的動作，現在不能另開一段或重做這題；請先查看原本的工作。',
  'branch-source-busy':'原本的工作還在進行，請等它結束、看過結果後再送出。',
  'branch-source-input-unfinished':'來源訊息尚未處理完，這次沒有開始新的執行。',
  'branch-source-unavailable':'來源已撤回、移到垃圾桶或正在變更，這次沒有開始新的執行。',
  'branch-source-changed':'原本的工作剛有變動，請先查看，再試一次。',
  'branch-native-work-unsettled':'幫手 AI 還有未完成或結果不確定的工作，確認之前不能重做這題。',
  'branch-native-termination-unconfirmed':'還無法確認原本的幫手 AI 已經停下來，所以這次不會重新執行。',
  'branch-source-runtime-unqualified':'你的 Mira 還不支援安全地另開一段，請先更新 Mira。',
  'branch-draft-too-large-select-fewer-requirements':'選取的原文超過草稿容量，請減少選取，並在新草稿補齊必要條件。',
  'branch-request-conflict':'這次另開一段的重試內容和上次不一樣；原本那一段與紀錄都保留，請先查看。',
  'rerun-already-pending':'這則訊息已經有一次重做在排隊或進行中，請先看那一次的結果。',
  'rerun-source-unfinished-or-routed':'這則訊息還沒結束，或已轉交到其他對話，請到轉交後的對話查看。',
  'work-transition-in-progress':'Mira 正在更新這項工作，請稍候再試。',
  'service-state-changed':'狀態剛有變動；這次沒有開始新的工作，草稿仍保留。'});
const inputFiles=createInputFiles({document,api,context:()=>[sessionEpoch,current?.workId,selectedConversation],storage:localStorage,uuid:()=>crypto.randomUUID(),onError:message=>error(message),onImageFiles:files=>attachImageFiles(files)});
let noticeTimer;
function error(message){$('error').textContent=message;$('error').hidden=!message;}
function notice(message,options){
  clearTimeout(noticeTimer);
  const el=$('notice'),bar=$('notice-bar');
  el.textContent=message;el.hidden=!message;
  if(bar)bar.hidden=!message;
  const autoHideMs=options?.autoHideMs??0;
  if(message&&autoHideMs>0){
    noticeTimer=setTimeout(()=>{if($('notice')?.textContent===message)notice('');},autoHideMs);
    noticeTimer?.unref?.();
  }
}
$('notice-dismiss')?.addEventListener?.('click',()=>notice(''));
/** Upcoming schedule items from personal memory on the welcome page (Mira cannot message the owner at a set time). */
function renderReminders(list){
  const box=$('welcome-reminders');if(!box)return;
  const lines=(Array.isArray(list)?list:[]).map(item=>{const line=node('p','');line.replaceChildren(node('strong',item.when),node('span',item.title));return line;});
  box.replaceChildren(...(lines.length?[node('p','接下來','eyebrow'),...lines]:[]));box.hidden=!lines.length;
}
/** The welcome heading follows the time of day, and Mira's newest diary line (last week only) sits under it. */
function greeting(hour){
  return hour<5?'這麼晚還沒睡呀，想處理什麼？':hour<11?'早安，今天想處理什麼？':hour<14?'午安，今天想處理什麼？':hour<18?'下午好，想處理什麼？':'晚上好，今天想處理什麼？';
}
function renderWelcome(diary){
  const heading=$('welcome-greeting');if(heading)heading.textContent=greeting(new Date().getHours());
  const line=$('welcome-diary');if(!line)return;
  const text=diary&&typeof diary.text==='string'?diary.text:'';
  line.replaceChildren(...(text?[node('span','Mira 的手帳','eyebrow'),node('span',text)]:[]));line.hidden=!text;
}
/** At most once a night per conversation, after midnight and before five; the owner can turn it off. Browser storage
 * only keeps this viewer's choice; without it the note may show again, which is harmless. */
function nightNote(){
  const now=new Date(),hour=now.getHours();if(hour>=5)return;
  const key='mira-night:'+(selectedConversation||current?.workId||'')+':'+now.toDateString();
  try{if(localStorage.getItem('mira-night-off')==='1'||localStorage.getItem(key)==='1')return;localStorage.setItem(key,'1');}catch{}
  $('night-text').textContent=`已經${hour===0?'過午夜':'凌晨 '+hour+' 點'}了，這段做完就去休息吧。`;$('night-note').hidden=false;
}
$('night-off').onclick=()=>{try{localStorage.setItem('mira-night-off','1');}catch{}$('night-note').hidden=true;};
function disconnected(){readEpoch++;$('connection').textContent='連線中斷，等待重連';clearOutputs();inputFiles.clearPreview();}
const readContext=()=>JSON.stringify([sessionEpoch,selectedConversation,readEpoch]);
/** At most one active read plus one pending refresh for each current owner.
 * New owners need not wait for an obsolete response; old jobs cannot clear them. */
function coalescedRead(context,read){
  let active;
  const cycle=()=>{let resolve,reject;const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});return {promise,resolve,reject};};
  return ()=>{
    const key=context();
    if(active?.key===key){active.pending??=cycle();return active.pending.promise;}
    const job={key,current:cycle()};active=job;
    const owns=()=>context()===key;
    void(async()=>{
      try{
        while(owns()){
          const current=job.current;
          try{const result=await read(owns);current.resolve(owns()?result:undefined);}
          catch(error){
            if(!owns())current.resolve();
            // An already requested newer observation gets its chance after a
            // failed read; don't disconnect and invalidate that queued retry.
            else if(job.pending)job.pending.promise.then(current.resolve,current.reject);
            else current.reject(error);
          }
          if(!owns()||!job.pending)break;
          job.current=job.pending;job.pending=undefined;
        }
      }finally{
        job.pending?.resolve();
        if(active===job)active=undefined;
      }
    })();
    return job.current.promise;
  };
}
function pollRefresh(){const owner=readContext();void refresh().catch(()=>{if(owner===readContext())disconnected();});}
function apiUrl(path){
  const route=path.split('?')[0],suffix=selectedConversation&&!['login','local-login','logout','session','conversations','projects'].includes(route)
    ?(path.includes('?')?'&':'?')+'conversation='+encodeURIComponent(selectedConversation):'';
  return '/api/'+path+suffix;
}
async function api(path,data,quietAuth=false,isCurrent=()=>true){
  const epoch=sessionEpoch;
  const response=await fetch(apiUrl(path),{method:data===undefined?'GET':'POST',credentials:'same-origin',
    headers:data===undefined?{}:{'Content-Type':'application/json','X-Mira-CSRF':csrf},body:data===undefined?undefined:JSON.stringify(data)});
  const value=await response.json();if(epoch!==sessionEpoch||!isCurrent())throw Error('登入狀態已改變。');
  if(!response.ok){if(response.status===401&&path!=='login'&&!quietAuth)showLogin(value.error);const failure=Error(errors[value.error]??'操作未完成，請稍後查看狀態。');failure.code=value.error;if(value.error==='conversation-title-changed'&&typeof value.currentTitle==='string')failure.currentTitle=value.currentTitle;throw failure;}return value;
}
function showLogin(reason='login-required'){presentation.resetNavigation();sessionEpoch++;closeBranchPreview();rerunOf=undefined;clearPastedImages();clearLiveDelta();inputFiles.clear();csrf='';current=undefined;events?.close();$('resource-status').replaceChildren();clearOutputs(true);renderRoutedContext();renderExecutionStatus();clearMemory();items.clear();render();$('message').value='';notice('');
  conversations.clear();catalogRequest++;nextConversationPage=null;
  clearTimeout(conversationSearchTimer);
  searchSourceCursor=undefined;searchMatchRequest++;searchUnavailable=0;
  $('conversation-match').hidden=true;$('conversation-match').replaceChildren();
  $('conversation-query').value='';$('conversation-search-status').textContent='';
  $('conversation-list').replaceChildren();$('more-chats').hidden=true;$('conversation-navigation').hidden=true;
  clearProjects();
  $('connecting').hidden=!privateNetwork;$('workspace').hidden=true;$('login').hidden=privateNetwork;$('connection').textContent='尚未連接';
  if(privateNetwork){const code=typeof reason==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(reason)?reason:'connection-unavailable';
    // A restarted host (a Main switch, or the owner restarting it) drops the old session: connect again by itself.
    if(wasConnected&&privateRetries<60){$('connecting').replaceChildren(node('p','正在重新連接 Mira…'));schedulePrivateRetry();}
    else $('connecting').replaceChildren(node('p',`目前無法連接 Mira（${code}）。請重新整理；若仍無法連線，請確認你的電腦與 Tailscale 是否正常。`));}else $('code').focus();}

function schedulePrivateRetry(){
  clearTimeout(privateRetry);
  privateRetry=setTimeout(async()=>{
    privateRetries++;
    try{csrf=(await api('session',undefined,true)).csrf;await connected();privateRetries=0;}
    catch(failure){if(!csrf||!current)showLogin(failure.code??'connection-unavailable');}
  },Math.min(10000,1000+privateRetries*500));
  privateRetry?.unref?.();
}
function updateComposerPlaceholder(){
  const message=$('message');if(!message||message.dataset?.ideaPrompt==='1')return;
  message.placeholder=presentation.mobile()?'跟 Mira 說…（輸入 / 用指令）':'跟 Mira 說…（輸入 / 使用快捷指令，Ctrl+V 可直接貼圖）';
}
function draft(){
  $('discard').hidden=!pending;$('draft-state').textContent=pending?'這則訊息的保存回覆尚待確認。':presentation.mobile()?'Enter 換行':'Enter 送出，Shift + Enter 換行';
  $('send').textContent=pending?'重試保存':rerunOf?'送出並重做這題':'送出';inputFiles.lock(!!pending||busy);
  $('rerun-draft').hidden=!rerunOf;$('cancel-rerun').disabled=!!pending||busy;
  updateComposerPlaceholder();
  presentation.resizeComposer();
}
function clearPending(){pending=undefined;localStorage.removeItem(storageKey);draft();}
function saveDraft(){if(current)localStorage.setItem('mira-draft:'+current.workId,$('message').value);}
function saveRerun(){if(current){const key='mira-rerun:'+current.workId;if(rerunOf)localStorage.setItem(key,rerunOf);else localStorage.removeItem(key);}}
function closeBranchPreview(){branchViewEpoch++;branchView=undefined;$('branch-panel').hidden=true;$('branch-panel').replaceChildren();}
function showBranchPanel(){const panel=$('branch-panel');panel.hidden=false;selectTab(false);panel.scrollIntoView?.({block:'start'});panel.focus();return panel;}
async function openBranchPreview(item){
  if(busy||switching||creatingConversation||!current)return;
  const epoch=sessionEpoch,ticket=++branchViewEpoch,key='mira-branch-request:'+selectedConversation;
  let retry;try{retry=JSON.parse(sessionStorage.getItem(key)??'null');}catch{error('另開一段的重試紀錄讀不到，請先查看原本的對話；不會重複送出新的要求。');return;}
  branchView={cutoff:retry?.cutoffRequestId??item.id,selected:new Set(retry?.carriedRequestIds??[item.id]),rows:new Map(retry?[]:[[item.id,{...item,revision:item.binding?.revision??current.revision}]]),next:0,retry,key,loading:false};
  const view=branchView,panel=showBranchPanel();panel.replaceChildren(node('p','正在讀取截點以前的要求…'));
  const owns=()=>epoch===sessionEpoch&&ticket===branchViewEpoch&&branchView===view;
  const draw=()=>{
    if(!owns())return;
    const focus=rememberFocus(panel),scrollTop=view.choices?.scrollTop??0;
    const heading=node('h3',view.retry?'取回上次另開的那一段':'選擇要帶進新對話的要求');
    const explanation=node('p',`來源「${view.source?.title??'目前對話'}」。只帶入勾選的訊息，不含附件和回答。建立後還能編輯。`,'subtle');
    const choices=node('div','','branch-choices');
    for(const row of [...view.rows.values()].sort((a,b)=>a.sequence-b.sequence)){
      const label=node('label','','branch-choice'),check=document.createElement('input');check.type='checkbox';check.checked=view.selected.has(row.id);check.disabled=!!view.retry||view.loading;check.dataset.focusKey='branch-select:'+row.id;
      check.onchange=()=>{if(check.checked)view.selected.add(row.id);else view.selected.delete(row.id);draw();};
      const text=node('span','','branch-choice-text');text.append(node('strong','訊息 '+row.sequence+'，版本 '+row.revision),node('span',row.message));label.append(check,text);choices.append(label);
    }
    const count=node('p',`已選 ${view.selected.size} 則。`+(view.next!==null?'還有較後的要求未載入，請按下方按鈕查看。':'已載入截點以前的全部使用者訊息。'),'subtle');
    const actions=node('div','','branch-controls');
    if(view.next!==null){const more=button('載入更多要求',()=>void load());more.disabled=view.loading;actions.append(more);}
    const create=button(view.retry?'重試取回同一段':'另開一段並建立草稿',async()=>{
      if(creatingConversation||!owns())return;
      if(!view.selected.size||view.selected.size>256){error('請選取 1–256 則要求；較長內容可在草稿整理後送出。');return;}
      creatingConversation=true;
      try{
        saveDraft();view.retry??={clientRequestId:crypto.randomUUID(),cutoffRequestId:view.cutoff,carriedRequestIds:[...view.selected]};
        sessionStorage.setItem(view.key,JSON.stringify(view.retry));draw();create.disabled=true;
        const result=await api('conversations/branch',view.retry,false,owns);
        if(!owns())return;sessionStorage.removeItem(view.key);creatingConversation=false;trashView=false;
        await switchConversation(result.conversation.id);notice('已另開一段並放入草稿，編輯後再送出。');$('message').focus();
      }catch(e){if(owns()){
        if(e.code==='branch-draft-too-large-select-fewer-requirements'||e.code==='invalid-branch-selection'){sessionStorage.removeItem(view.key);view.retry=null;}
        error(e.message);
      }}finally{creatingConversation=false;if(owns())draw();}
    });create.disabled=view.loading||creatingConversation||!view.selected.size;
    const close=button('關閉預覽',()=>{if(!creatingConversation){closeBranchPreview();$('message').focus();}});close.disabled=creatingConversation;
    actions.append(create,close);panel.replaceChildren(heading,explanation,choices,count,actions);view.choices=choices;choices.scrollTop=scrollTop;restoreFocus(panel,focus,panel);
  };
  const load=async()=>{
    if(!owns()||view.loading||view.next===null)return;view.loading=true;draw();
    try{const page=await api('conversations/branch-selection?cutoff='+encodeURIComponent(view.cutoff)+'&after='+view.next,undefined,false,owns);
      if(!owns())return;view.source=page.source;for(const row of page.items)view.rows.set(row.id,row);view.next=page.nextAfter;
    }catch(e){if(owns())error(e.message);}finally{view.loading=false;draw();}
  };
  await load();
}
async function openRerunPreview(item){
  if(busy||pending||switching||creatingConversation||!current)return;
  closeBranchPreview();const epoch=sessionEpoch,ticket=branchViewEpoch,panel=showBranchPanel();
  const owns=()=>epoch===sessionEpoch&&ticket===branchViewEpoch;panel.replaceChildren(node('p','正在讀取原工作…'));
  try{const source=await api('conversations/input?id='+encodeURIComponent(item.id),undefined,false,owns);if(!owns())return;
    const content=node('div',source.message,'search-original');
    panel.replaceChildren(node('h3','重做這題'),
      node('p','這會重新執行一次，可能再次改動檔案。原附件不會自動附上。','subtle'),
      node('h4','要重做的原文'),content);
    if(source.answer)panel.append(node('h4','原本的回覆（僅供參考，不會帶進新要求）'),node('div',source.answer,'search-original'));
    panel.append(button('帶入草稿，先編輯再送出',()=>{
      if(!owns()||busy||pending)return;
      if(inputFiles.hasSelection()){error('已經選了附加檔案，請先處理目前的草稿，再重做這題。');return;}
      if($('message').value.trim()&&!confirm('目前輸入框已有草稿。要以原工作文字取代嗎？'))return;
      rerunOf=item.id;$('message').value=source.message;saveDraft();saveRerun();closeBranchPreview();draft();$('message').focus();
      notice('請寫明這次要重做或保留的部分；按「送出並重做這題」才會開始。');
    }),button('取消',()=>{closeBranchPreview();$('message').focus();}));
  }catch(e){if(owns()){panel.replaceChildren(node('p',e.message),button('關閉',closeBranchPreview));}}
}
function matchesImageReceipt(expected,item){
  const want=Array.isArray(expected?.images)?expected.images:[];
  const got=Array.isArray(item?.images)?item.images:[];
  return want.length===got.length&&want.every((img,i)=>got[i]?.imageId===img.imageId&&got[i]?.mimeType===img.mimeType&&got[i]?.name===img.name);
}
function accept(item){
  if(pending&&item.clientRequestId===pending.clientRequestId&&item.message===pending.message&&pending.rerunOf===item.rerunOf&&matchesAttachmentReceipt(pending,item)&&matchesImageReceipt(pending,item)){
    inputFiles.accepted(pending.attachments);
    clearPastedImages();
    if($('message').value===pending.message)$('message').value='';rerunOf=undefined;saveRerun();clearPending();saveDraft();notice('');
  }
  const old=items.get(item.id),rank={queued:0,running:1,answered:2,blocked:2,routed:2};
  if(!old||rank[item.state]>=rank[old.state])items.set(item.id,item);
}
let liveDelta={generationId:'',thinking:'',text:''};
function clearLiveDelta(){liveDelta={generationId:'',thinking:'',text:''};const el=document.getElementById('live-stream-preview');el?.remove?.();}
function renderLiveDelta(){
  const running=[...items.values()].sort((a,b)=>b.sequence-a.sequence).find(i=>i.state==='running');
  if(!running||(!liveDelta.thinking&&!liveDelta.text)){document.getElementById('live-stream-preview')?.remove?.();return;}
  const turn=document.getElementById('turn-'+running.id);
  const answer=turn?.children?.[1];
  if(!answer)return;
  let box=document.getElementById('live-stream-preview');
  if(!box){box=node('div','','live-stream-preview');box.id='live-stream-preview';answer.append(box);}
  const wasOpen=box.querySelector?.('details')?.open===true;
  box.replaceChildren();
  if(liveDelta.thinking){
    const details=document.createElement('details');details.className='thinking-live';if(wasOpen)details.open=true;
    const summary=node('summary',liveDelta.text?'已思考（'+liveDelta.thinking.length+' 字）':'思考中（'+liveDelta.thinking.length+' 字）…');
    const pre=node('pre',liveDelta.thinking,'thinking-body');
    details.append(summary,pre);box.append(details);
  }
  if(liveDelta.text){
    const body=node('div','','live-stream-text');renderMarkdown(body,liveDelta.text,document);box.append(body);
  }
  const scroller=$('chat-scroll');
  if(scroller&&scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<120)scroller.scrollTop=scroller.scrollHeight;
}
function render(){
  const owner=JSON.stringify([sessionEpoch,current?.workId,selectedConversation]),reset=owner!==renderOwner;
  if(reset){renderedTurns.clear();renderedOrder=[];renderOwner=owner;}
  const routes=new Map();for(const route of current?.routes??[])if(!routes.has(route.sourceRequestId))routes.set(route.sourceRequestId,route);
  const plans=[...items.values()].map(item=>{const route=item.state==='routed'?routes.get(item.id):undefined;
    return {item,route,itemKey:JSON.stringify(item),routeKey:route===undefined?undefined:JSON.stringify(route),pausedQueue:item.state==='queued'&&current?.paused,prior:renderedTurns.get(item.id)};});
  const unchanged=plan=>plan.prior?.itemKey===plan.itemKey&&plan.prior.routeKey===plan.routeKey&&plan.prior.pausedQueue===plan.pausedQueue;
  if(!reset&&plans.length===renderedOrder.length&&plans.every((plan,index)=>plan.item.id===renderedOrder[index]&&unchanged(plan)))return;
  renderedOrder=plans.map(plan=>plan.item.id);
  const scroller=$('chat-scroll'),follow=scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<80;
  const list=$('messages'),focus=rememberFocus(list),nodes=[];
  $('welcome').hidden=items.size>0;
  for(const plan of plans.sort((a,b)=>a.item.sequence-b.item.sequence)){
    if(unchanged(plan)){nodes.push(plan.prior.turn);continue;}
    const {item,route,pausedQueue,itemKey,routeKey}=plan;
    const turn=document.createElement('article');turn.className='turn';turn.id='turn-'+item.id;
    for(const [className,title,text] of [['question','你',item.message],['answer','Mira',item.state==='routed'?'要求已轉交到專案，後續進度與回覆會記錄在轉交後的對話。':item.outcome?.message??(pausedQueue?'訊息已保存；請按「繼續工作」解除暫停，不必重送。':item.state==='queued'?'訊息已保存，等待執行。':'正在處理這項工作。')]]){
      const section=document.createElement('div'),heading=document.createElement('h2'),p=document.createElement(className==='answer'?'div':'p');
      section.className=className;heading.textContent=title;
      if(className==='answer'){const status=document.createElement('span');status.className=pausedQueue||item.state!=='answered'?'state':'state state-done';status.textContent=pausedQueue?'對話已暫停，等待繼續':labels[item.state]??item.state;heading.append(status);}
      if(className==='answer'&&item.outcome?.message&&item.state!=='routed')renderMarkdown(p,text,document);else p.textContent=text;
      if(className==='answer'&&item.state==='routed'){
        const destination=route?.conversationId??item.route?.conversationId;
        const transfer=node('div','','route-result');
        if(destination)transfer.append(button('前往 '+(route?.project?.title??item.route?.project?.id??'轉交到的專案')+'：'+(route?.title??'專案對話'),()=>void switchConversation(destination)));
        if(route){transfer.append(node('p','轉交後的對話目前狀態：'+(labels[route.state]??route.state)+(route.paused?'（已暫停）':''),'subtle'));
          if(route.outcome?.message){const result=node('div','');renderMarkdown(result,route.outcome.message,document);transfer.append(result);}}
        else transfer.append(node('p','轉交後的對話進度載入中。','subtle'));
        section.append(heading,p,transfer);turn.append(section);continue;
      }
      section.append(heading,p);
      if(className==='question'||item.outcome?.message){
        const actions=node('div','','message-actions'),copy=button(className==='question'?'複製訊息':'複製回答',async()=>{
          try{await navigator.clipboard.writeText(text);notice(className==='question'?'訊息已複製。':'回答已複製。',{autoHideMs:3500});}
          catch{error('瀏覽器未允許複製，請長按或選取文字複製。');}
        });copy.dataset.focusKey='copy:'+item.id+':'+className;actions.append(copy);
        if(className==='question'&&current?.conversationsEnabled){
          const branch=button('從這裡另開一段',()=>void openBranchPreview(item));branch.dataset.focusKey='branch:'+item.id;actions.append(branch);
          if(!['queued','running','routed'].includes(item.state)){const rerun=button('重做這題…',()=>void openRerunPreview(item));rerun.dataset.focusKey='rerun:'+item.id;actions.append(rerun);}
        }
        const stuck=className==='answer'&&current?.resources?.main?.provider==='local-openai'&&
          (item.state==='blocked'||/卡住|上限|截斷|長度|無法完成/.test(item.outcome?.message??''));
        if(stuck&&(current?.mainRoutesEnabled||current?.conversationsEnabled)){
          const esc=button('本機卡關 → 升級處理…',()=>{
            const existing=section.querySelector?.('.escalate-box');
            if(existing){existing.remove();return;}
            const box=node('div','','escalate-box');
            box.append(node('span','選擇升級方式：'));
            if(current?.conversationsEnabled){
              box.append(button('用 /discuss 多模型討論重做',()=>{
                $('message').value='/discuss '+item.message;saveDraft();draft();presentation.resizeComposer();$('message').focus();
                notice('已填入 /discuss，按送出即可啟動匿名多模型討論。');
              }));
            }
            for(const row of (mainRoutes?.items??[]).filter(r=>r.id!=='local'&&r.state==='available')){
              box.append(button('切換主模型到 '+row.label,async()=>{
                if(!confirm('切換到 '+row.label+' 接手？Mira 會重新啟動（約半分鐘），完成後即可重做這題。'))return;
                try{
                  const result=await api('main-route',{route:row.id});
                  if(!result?.ok){notice('沒有切換：'+(result?.reason??'原因不明'));return;}
                  writeSwitch({route:row.id,label:row.label,at:Date.now()});
                  notice('正在切換到 '+row.label+'，Mira 重新啟動中，頁面會自己接回來。');
                }catch(e){error(e.message);}
              }));
            }
            section.append(box);
          });
          esc.dataset.focusKey='escalate:'+item.id;
          actions.append(esc);
        }
        section.append(actions);
      }
      turn.append(section);
    }renderedTurns.set(item.id,{itemKey,routeKey,pausedQueue,turn});nodes.push(turn);
  }
  for(const id of renderedTurns.keys())if(!items.has(id))renderedTurns.delete(id);
  const retained=new Set(nodes);
  for(const child of [...list.children])if(!retained.has(child))list.removeChild(child);
  for(let index=0;index<nodes.length;index++)if(list.children[index]!==nodes[index])list.insertBefore(nodes[index],list.children[index]??null);
  if(follow)scroller.scrollTop=scroller.scrollHeight;
  renderLiveDelta();
  restoreFocus(list,focus,$('message'));
}
function contextTokens(n){
  if(n>=10000)return `${Math.round(n/1000)}K`;
  if(n>=1000)return `${(n/1000).toFixed(1).replace(/\.0$/,'')}K`;
  return String(Math.round(n));
}
function renderContextStatus(info){
  const el=$('context-status');
  if(!info){el.hidden=true;el.textContent='';return;}
  const {level,percent,inputTokens,hardInputCap,archivedOutputs,omittedTurns}=info;
  const usage=percent===undefined?'':`${contextTokens(inputTokens)} / ${contextTokens(hardInputCap)}`;
  const details=usage?`${percent}%，${usage}`:'';
  const capacity=details?`（${details}）`:'';
  let message;
  if(level==='full'){
    message=`對話容量已滿${capacity}— 請精簡訊息、另開新對話，或調高本機上限／切換雲端模型`;
  }else if(level==='high'){
    const omitted=omittedTurns>0?`已暫時移出最早 ${omittedTurns} 輪進歷史索引`:'';
    const highDetails=[details,omitted].filter(Boolean).join('，');
    const advice=omitted?'建議另開新對話，或調高本機上限':'接近上限，建議準備另開新對話或調高本機上限';
    message=`對話容量偏高${highDetails?`（${highDetails}）`:''}— ${advice}`;
  }else if(level==='compact'){
    const summary=archivedOutputs>0?`已自動收合 ${archivedOutputs} 筆舊工具輸出，需要時會自動查回`:'已自動精簡較舊的工具輸出，對話仍連貫';
    message=usage?`對話容量 ${percent}%（${usage}）· ${summary}`
      :archivedOutputs>0?`已自動收合 ${archivedOutputs} 筆舊工具輸出以節省容量`:summary;
  }else{
    message=`對話容量寬裕${capacity}`;
  }
  el.hidden=false;
  el.className='context-status context-status-'+level;
  if(el.textContent!==message)el.textContent=message;
}
// Resources are observations from the existing authenticated state response, not admission guarantees.
function renderExecutionStatus(resources,active,paused=false,running=0){
  const main=resources?.main,reasons=[];
  if(main?.expired===true)reasons.push('使用期限已到，需要更新期限後才能繼續');
  // A reply in progress has its own call open; only a call left open with no work running needs the owner.
  if(main?.unresolved>0&&!(running>0))reasons.push('有一次呼叫中途斷掉，不確定模型有沒有收到；到「這次做了什麼」按「當作沒完成，繼續」就能接著用');
  if(main?.clockRegressed===true)reasons.push('電腦的日期比使用紀錄還早，請先確認電腦時間');
  if(main?.remainingCalls===0&&main.expired!==true&&main.clockRegressed!==true)
    reasons.push(main.window==='utc-day'?'今天的可用次數已用完':'可用次數已用完，需要更新後才能繼續');
  const region=$('execution-status');region.hidden=!reasons.length;
  region.textContent=reasons.length?'目前無法開始新的模型呼叫：'+reasons.join('；')+'。你仍可查看紀錄或先寫草稿。':'';
  if(active?.stopped){
    region.hidden=false;
    const safe=active.stopped.nextAction==='follow-up';
    const explanation=active.stopped.reason==='not-sent'?'上一輪在送出模型請求前停止。':active.stopped.reason==='not-delivered'?'上一輪已停止，但尚未正式交付。':'上一輪做了什麼、有沒有留下變動，還不確定。';
    region.textContent+=(region.textContent?' ':'')+explanation+(safe
      ?'原要求仍保留；'+(paused?'請先按「繼續工作」解除暫停，再送出接續要求。':'排除登入或使用限制後，可在對話中說「繼續」。')
      :'請先在你的電腦上查看狀況，才能繼續。');
  }
  const pressure=resources?.openRouter?.pressure;
  if(pressure?.state==='near-limit'||pressure?.state==='at-limit'){
    region.hidden=false;region.textContent+=(region.textContent?' ':'')+
      (pressure.state==='near-limit'?'OpenRouter 本機月帳已接近上限':'OpenRouter 本機月帳已達上限')+
      '（含尚未結算的預留）。其他模型仍可使用。';
  }
}
// The resource panel shows four things (owner 2026-12-02: 「這那麼多那麼雜 看了不舒服」): the main model, quota per
// vendor as bars, this conversation's usage, and what needs the owner, only when something does.
const VENDORS=[['openai','OpenAI'],['claudeCli','Claude'],['claude','Claude'],['agy','Gemini'],['agyThirdParty','Antigravity 3P']];
const MAIN_NAMES={'local-openai':'本機模型','openai-codex':'OpenAI','anthropic':'Claude','claude-cli':'Claude','agy-cli':'Gemini','openrouter':'OpenRouter'};
const finiteNumber=value=>typeof value==='number'&&Number.isFinite(value);
function untilText(iso,now=Date.now()){
  const at=typeof iso==='string'?Date.parse(iso):NaN;if(!Number.isFinite(at))return '';
  const ms=at-now;if(ms<=0)return '已重置';
  const hours=ms/3600000;
  return hours>=36?Math.round(hours/24)+' 天後重置':hours>=1?Math.round(hours)+' 小時後重置':Math.max(1,Math.round(ms/60000))+' 分鐘後重置';
}
function agoText(iso,now=Date.now()){
  const at=typeof iso==='string'?Date.parse(iso):NaN;if(!Number.isFinite(at))return '時間不明';
  const minutes=Math.max(0,(now-at)/60000);
  return minutes<2?'剛剛':minutes<90?Math.round(minutes)+' 分鐘前':minutes<48*60?Math.round(minutes/60)+' 小時前':Math.round(minutes/1440)+' 天前';
}
/** The tightest window of one vendor: the one with the most used. */
function tightestWindow(observed){
  let best=null;
  for(const w of observed?.windows??[]){
    if(w.disabled)continue;
    const used=finiteNumber(w.usedPercent)?w.usedPercent:finiteNumber(w.remainingPercent)?100-w.remainingPercent:null;
    if(used===null)continue;
    if(!best||used>best.used)best={used:Math.max(0,Math.min(100,used)),resetsAt:w.resetsAt??null};
  }
  return best;
}
function quotaRows(quota){
  const rows=[],seen=new Set();
  for(const [key,label] of VENDORS){
    if(seen.has(label))continue;
    const value=quota?.routes?.[key];if(!value||value.state==='unconfigured')continue;
    const observed=value.state==='observed'?value:value.lastKnown;
    const tight=tightestWindow(observed);
    if(!tight&&value.state!=='observed'&&!observed)continue;
    seen.add(label);
    rows.push({label,used:tight?.used??null,resetsAt:tight?.resetsAt??null,observedAt:observed?.observedAt??null,
      attemptedAt:value.attemptedAt??value.observedAt??observed?.observedAt??null,
      stale:!observed||value.state!=='observed'||observed.stale===true});
  }
  return rows;
}
/** Age of the oldest last attempt among the vendors shown, for the open-panel refresh. A vendor that could not be read
 * a minute ago counts as fresh, so a logged-out vendor does not trigger a refresh on every opening. */
function quotaAgeMs(quota,now=Date.now()){
  const times=quotaRows(quota).map(row=>Date.parse(row.attemptedAt??'')).filter(Number.isFinite);
  return times.length?now-Math.min(...times):Infinity;
}
function bar(used,reserve,stale){
  const outer=node('div','','quota-bar'+(stale?' stale':''));
  const fill=node('div','','quota-fill'+(used!==null&&used>=100-reserve?' over':''));
  fill.style.width=(used??0)+'%';outer.append(fill);
  const line=node('div','','quota-reserve');line.style.left=(100-reserve)+'%';line.title='保留給你的 '+reserve+'% 從這裡開始';outer.append(line);
  return outer;
}
function usageSplit(usage){
  let local=0,cloud=0,localCache=0,cloudCache=0,localCalls=0,cloudCalls=0,unknown=0;
  for(const group of usage?.groups??[]){
    const total=group.tokenUsage?.total?.knownTotal;
    if(!finiteNumber(total)){unknown++;continue;}
    const cache=finiteNumber(group.tokenUsage?.cacheRead?.knownTotal)?group.tokenUsage.cacheRead.knownTotal:0;
    const calls=finiteNumber(group.requestCount)?group.requestCount:0;
    if(/local|qwen|cyber-frost/i.test(String(group.route)+' '+String(group.model))){
      local+=total;localCache+=cache;localCalls+=calls;
    }else{
      cloud+=total;cloudCache+=cache;cloudCalls+=calls;
    }
  }
  return {local,cloud,localCache,cloudCache,localActive:Math.max(0,local-localCache),cloudActive:Math.max(0,cloud-cloudCache),localCalls,cloudCalls,unknown};
}
const tokens=n=>n>=10000?(n/10000).toFixed(n>=100000?0:1)+' 萬':String(Math.round(n));
function fmtUsd(value){
  if(!finiteNumber(value))return '';
  const rounded=Math.round(value*100)/100;
  return Number.isInteger(rounded)?'$'+rounded:'$'+rounded.toFixed(2);
}
function openRouterQuotaRow(quota,openRouter){
  const route=quota?.routes?.openrouter;
  const activeRoute=route&&route.state!=='unconfigured'?route:null;
  const observed=activeRoute?(activeRoute.state==='observed'?activeRoute:activeRoute.lastKnown):null;
  const credits=observed?.credits;
  const hostCap=finiteNumber(openRouter?.monthlyLimitUsd)?openRouter.monthlyLimitUsd:null;
  const keyCap=finiteNumber(credits?.keyLimitUsd)?credits.keyLimitUsd:null;
  const cap=hostCap!==null&&keyCap!==null?Math.min(hostCap,keyCap):(hostCap??keyCap);
  const monthly=finiteNumber(credits?.usageMonthlyUsd)?credits.usageMonthlyUsd:null;
  const spent=monthly!==null?monthly:
    finiteNumber(openRouter?.committedUsd)?openRouter.committedUsd:
    finiteNumber(openRouter?.spentUsd)?openRouter.spentUsd:
    finiteNumber(credits?.usageUsd)?credits.usageUsd:null;
  const remaining=finiteNumber(credits?.keyLimitRemainingUsd)?credits.keyLimitRemainingUsd:null;
  const effectiveCap=cap??(remaining!==null&&spent!==null?remaining+spent:null);
  if(!activeRoute&&effectiveCap===null&&spent===null&&remaining===null)return null;
  const usedPct=effectiveCap&&effectiveCap>0&&spent!==null?Math.max(0,Math.min(100,spent/effectiveCap*100)):
    effectiveCap&&effectiveCap>0&&remaining!==null?Math.max(0,Math.min(100,(effectiveCap-remaining)/effectiveCap*100)):null;
  const valueText=monthly!==null&&effectiveCap!==null?'本月已用 '+fmtUsd(monthly)+' / '+fmtUsd(effectiveCap):
    remaining!==null&&effectiveCap!==null?'剩 '+fmtUsd(remaining)+' / '+fmtUsd(effectiveCap):
    spent!==null&&effectiveCap!==null?'已用 '+fmtUsd(spent)+' / '+fmtUsd(effectiveCap):
    remaining!==null?'剩 '+fmtUsd(remaining):
    spent!==null?'已用 '+fmtUsd(spent):
    effectiveCap!==null?'月上限 '+fmtUsd(effectiveCap)+'（尚未查詢）':'讀不到';
  const stale=Boolean(activeRoute&&(!observed||activeRoute.state!=='observed'||observed.stale===true));
  return {label:'OpenRouter',valueText,usedPct,stale,observedAt:observed?.observedAt??null};
}
function capBar(usedPct,stale){
  const outer=node('div','','quota-bar'+(stale?' stale':''));
  const fill=node('div','','quota-fill'+(usedPct!==null&&usedPct>=90?' over':''));
  fill.style.width=(usedPct??0)+'%';outer.append(fill);
  return outer;
}
async function saveReserve(percent){
  const value=Math.max(0,Math.min(95,Math.round(Number(percent))));
  try{
    const res=await api('reserve',{reservePercent:value});
    const next=finiteNumber(res?.reservePercent)?res.reservePercent:value;
    if(current)current={...current,reservePercent:next};
    renderSettingsReserve();
    if(current)renderResources(current.resources,current);
  }catch(e){error(e.message);}
}
function renderSettingsReserve(){
  const reserve=finiteNumber(current?.reservePercent)?current.reservePercent:20;
  const editable=current?.reserveEditable===true;
  if($('reserve-setting'))$('reserve-setting').textContent=`用訂閱方案的雲端模型時，每個額度週期會留 ${reserve}% 給你自己用，Mira 不會用到這一段。`+(editable?'直接拉動下方滑桿就會立即生效並寫入設定。':'要改比例，請改主機設定檔裡的 quotaReservePercent。');
  const editor=$('reserve-editor'),range=$('reserve-range'),val=$('reserve-range-value');
  if(editor)editor.hidden=!editable;
  if(range)range.value=String(reserve);
  if(val)val.textContent=reserve+'%';
}
function renderResources(resources,state){
  renderExecutionStatus(resources,state?.active,state?.paused,state?.running);
  const region=$('resource-status'),focus=rememberFocus(region);
  const auditOpen=[...region.children].some(child=>child.open&&child.dataset?.permissionAudit===state?.workId);
  try{region.replaceChildren();
  const quota=resources?.providerUsage,quotaButton=$('provider-usage-refresh');quotaButton.hidden=!quota;
  const refreshCooldownMs=quota?.refreshAllowedInMs>0?quota.refreshAllowedInMs:0;
  quotaButton.disabled=quotaRefreshing||quota?.state==='refreshing'||quota?.state==='storage-unavailable'||quota?.clockRegressed===true||refreshCooldownMs>0;
  let refreshLabel='更新額度';
  if(quotaRefreshing||quota?.state==='refreshing')refreshLabel='正在更新額度…';
  else if(refreshCooldownMs>0){
    const secs=Math.max(1,Math.ceil(refreshCooldownMs/1000));
    refreshLabel=`更新額度（${secs>=60?Math.ceil(secs/60)+' 分鐘後可再查':secs+' 秒後可再查'}）`;
  }else if(quota?.state==='storage-unavailable')refreshLabel='更新額度（紀錄暫時無法寫入）';
  else if(quota?.clockRegressed===true)refreshLabel='更新額度（請先確認電腦時間）';
  quotaButton.textContent=refreshLabel;quotaButton.title=refreshLabel;
  renderAttention(region,state);
  renderLiveAttention(state);
  const main=node('div','','resource-group');main.append(node('h3','主模型'));
  const m=resources?.main;
  main.append(node('p',m?(MAIN_NAMES[m.provider]??m.provider??'不明')+(m.model?'（'+m.model+'）':''):'讀不到主模型。','resource-main'));
  region.append(main);
  if(quota){
    const reserve=finiteNumber(state?.reservePercent)?state.reservePercent:20;
    const part=node('div','','resource-group');part.append(node('h3','額度'));
    const rows=quotaRows(quota);
    if(quota.state==='refreshing')part.append(node('p','正在更新額度…','subtle'));
    if(!rows.length)part.append(node('p',quota.state==='not-queried'?'還沒查過額度。':'讀不到額度。','subtle'));
    const reserveNote=node('p','直線右邊是保留給你的 '+reserve+'%，Mira 不會用到。','subtle');
    const subRows=[];
    for(const row of rows){
      const line=node('div','','quota-row');
      const head=node('p','','quota-head');
      const nameEl=node('span',row.label,'quota-name');
      const valEl=node('span',row.used===null?'讀不到':'剩 '+Math.round(100-row.used)+'%'+(row.resetsAt?'，'+untilText(row.resetsAt):''),'quota-value');
      const conserving=row.used!==null&&row.used>=Math.max(0,100-reserve-20)&&row.used<100-reserve;
      if(conserving)valEl.append(node('span','省電','eco-badge'));
      head.append(nameEl,valEl);
      const b=bar(row.used,reserve,row.stale);
      subRows.push({used:row.used,bar:b});
      line.append(head,b);
      if(row.stale)line.append(node('p',agoText(row.observedAt)+'的資料','subtle'));
      part.append(line);
    }
    part.append(reserveNote);
    if(state?.reserveEditable===true){
      const ctrl=node('div','','reserve-control');
      const slider=node('input','');slider.type='range';slider.min='0';slider.max='95';slider.step='5';slider.value=String(reserve);
      slider.setAttribute('aria-label','保留給你的雲端額度比例');slider.dataset.focusKey='reserve-slider';
      const val=node('span',reserve+'%','reserve-value');
      slider.oninput=()=>{
        const next=Number(slider.value);
        val.textContent=next+'%';
        reserveNote.textContent='直線右邊是保留給你的 '+next+'%，Mira 不會用到。';
        for(const s of subRows){
          const fill=s.bar.children?.[0],tick=s.bar.children?.[1];
          if(fill)fill.className='quota-fill'+(s.used!==null&&s.used>=100-next?' over':'');
          if(tick){tick.style.left=(100-next)+'%';tick.title='保留給你的 '+next+'% 從這裡開始';}
        }
      };
      slider.onchange=()=>{void saveReserve(Number(slider.value));};
      ctrl.append(slider,val);
      part.append(ctrl);
    }
    const orRow=openRouterQuotaRow(quota,resources?.openRouter);
    if(orRow){
      const line=node('div','','quota-row');
      const head=node('p','','quota-head');head.append(node('span',orRow.label,'quota-name'),node('span',orRow.valueText,'quota-value'));
      line.append(head,capBar(orRow.usedPct,orRow.stale));
      if(orRow.stale&&orRow.observedAt)line.append(node('p',agoText(orRow.observedAt)+'的資料','subtle'));
      part.append(line);
    }
    region.append(part);
  }
  const usage=resources?.workUsage,split=usageSplit(usage);
  const localShown=split.localCache>0?split.localActive:split.local,cloudShown=split.cloudCache>0?split.cloudActive:split.cloud;
  const total=localShown+cloudShown;
  const use=node('div','','resource-group');use.append(node('h3','這段對話的用量'));
  if(!usage||(!split.local&&!split.cloud&&!split.unknown))use.append(node('p','還沒有用量。','subtle'));
  else{
    const stack=node('div','','usage-bar');
    if(total>0)for(const [kind,value] of [['local',localShown],['cloud',cloudShown]])if(value){const piece=node('div','','usage-'+kind);piece.style.width=(value/total*100)+'%';stack.append(piece);}
    use.append(stack);
    const legend=node('p','','usage-legend');
    legend.append(node('span','本機 '+tokens(localShown)+' tokens','legend-local'),node('span','雲端 '+tokens(cloudShown)+' tokens','legend-cloud'));
    use.append(legend);
    const cacheParts=[];
    if(split.localCache>0)cacheParts.push('本機 '+tokens(split.localCache)+' tokens（含快取累計 '+tokens(split.local)+'，共 '+split.localCalls+' 次呼叫）');
    if(split.cloudCache>0)cacheParts.push('雲端 '+tokens(split.cloudCache)+' tokens（含快取累計 '+tokens(split.cloud)+'，共 '+split.cloudCalls+' 次呼叫）');
    if(cacheParts.length)use.append(node('p','快取重用：'+cacheParts.join('；'),'subtle'));
    if(split.unknown)use.append(node('p','另有 '+split.unknown+' 種呼叫沒有回報用量。','subtle'));
  }
  region.append(use);
  renderDiscussionRecords(region,state);
  renderPermissionAudit(region,state,auditOpen);
  }finally{restoreFocus(region,focus,$('work-details-toggle'));}
}
/** Only what the owner can act on; nothing when all is well. */
function unknownRecoveryCalls(state){
  if(!state)return [];
  const calls=(state.recoveryCalls??[]).filter(call=>call.category==='result-unknown').map(call=>({id:call.id,target:'main'}));
  const seen=new Set(calls.map(call=>call.id));
  for(const worker of [...(state.workers??[]),...(state.poolRecoveryWorkers??[])]){
    if(worker.category!=='result-unknown'||seen.has(worker.id))continue;
    seen.add(worker.id);
    calls.push({id:worker.id,target:'worker',pool:worker.pool,crossConversation:!!worker.crossConversation});
  }
  return calls;
}
function appendUnknownCallRecovery(container,unknownCalls){
  const crossConversation=unknownCalls.filter(call=>call.crossConversation);
  const pools=[...new Set(crossConversation.map(call=>call.pool).filter(Boolean))];
  const copy=crossConversation.length?`其他對話中有呼叫的結果尚未確認，鎖住了幫手 AI 通道${pools.length?`（${pools.join('、')}）`:''}。Mira 不會重送任何呼叫。`
    :unknownCalls.length===1?'有一次呼叫中途斷掉，不確定模型有沒有收到。Mira 不會自己重送。'
    :'有 '+unknownCalls.length+' 次呼叫中途斷掉，不確定模型有沒有收到。Mira 不會自己重送。';
  container.append(node('p',copy));
  const result=node('p','','subtle');result.setAttribute('role','status');
  const control=button('當作沒完成，繼續',async()=>{
    if(!current||!csrf)return;const owner=readContext();control.disabled=true;result.textContent='正在記下…';
    try{
      for(const call of unknownCalls)await api('reconcile',call.target==='main'?{callId:call.id}:{callId:call.id,target:call.target},false,()=>owner===readContext());
      if(owner===readContext()){notice('記下了：那次呼叫當作沒完成，沒有重送任何東西。要接著做就在對話裡說。');await refresh();}
    }catch(e){if(owner===readContext())result.textContent=e.code==='reconcile-busy'?'Mira 正在做事，這輪做完再按。':'沒有記成功：'+e.message;control.disabled=false;}
  });
  container.append(control,result);
}
function renderLiveAttention(state){
  const box=$('live-attention');if(!box)return;
  const unknownCalls=unknownRecoveryCalls(state);
  if(!unknownCalls.length){box.hidden=true;box.replaceChildren();return;}
  const card=node('div','','attention-card');
  const head=node('div','','attention-header');
  head.append(node('span','需要確認','attention-badge'),node('strong',unknownCalls.some(call=>call.crossConversation)?'有幫手 AI 通道待解鎖':'上一輪有呼叫中途斷掉'));
  card.append(head);
  appendUnknownCallRecovery(card,unknownCalls);
  box.replaceChildren(card);
  box.hidden=false;
}
function renderAttention(region,state){
  if(!state)return;
  const unknownCalls=unknownRecoveryCalls(state);
  const stopped=state.active?.stopped&&state.active.stopped.nextAction!=='follow-up';
  if(!unknownCalls.length&&!stopped)return;
  const part=node('div','','resource-group attention');part.append(node('h3','需要你處理的事'));
  if(unknownCalls.length)appendUnknownCallRecovery(part,unknownCalls);
  if(stopped)part.append(node('p','上一輪停在一半，要先在你的電腦上看看做到哪裡。'));
  region.append(part);
}
function renderApprovals(approvals){
  const box=$('live-approvals');if(!box)return;
  const list=Array.isArray(approvals)?approvals:[];
  if(!list.length){box.hidden=true;box.replaceChildren();return;}
  box.replaceChildren();box.hidden=false;
  const risks=new Map([['low','低風險'],['medium','中風險'],['high','高風險']]);
  const recommendations=new Map([['allow','建議允許'],['deny','建議拒絕']]);
  for(const item of list){
    const card=node('div','','approval-card');
    const head=node('div','','approval-header');
    head.append(node('span','L2 權限確認','approval-badge'));
    if(risks.has(item.risk))head.append(node('span',risks.get(item.risk),'approval-risk approval-risk-'+item.risk));
    if(recommendations.has(item.recommendation))head.append(node('span',recommendations.get(item.recommendation),'approval-rec approval-rec-'+item.recommendation));
    head.append(node('strong',String(item.title??'需要確認操作')));
    const detail=node('pre',String(item.detail??''),'approval-detail');
    const actions=node('div','','approval-actions');
    const denyRecommended=item.recommendation==='deny';
    const decisions=[
      ['allow-once','允許這次',denyRecommended?'quiet':'approval-allow'],
      ...(item.scopeKey?[['allow-conversation','這段對話都允許','quiet']]:[]),
      ['deny','拒絕',denyRecommended?'approval-deny-primary':'quiet approval-deny'],
    ];
    const buttons=[];
    for(const [decision,label,cls] of decisions){
      const btn=node('button',label,cls);
      btn.type='button';
      btn.addEventListener('click',async()=>{
        for(const b of buttons)b.disabled=true;
        try{
          const res=await api('approvals',{id:item.id,decision});
          renderApprovals(res?.pendingApprovals??[]);
        }catch(e){
          for(const b of buttons)b.disabled=false;
          error(e.message);
        }
      });
      buttons.push(btn);
      actions.append(btn);
    }
    card.append(head);
    if(item.explanation)card.append(node('p',item.explanation,'approval-explanation'));
    if(item.judgeSource)card.append(node('p',item.judgeSource,'approval-source subtle'));
    card.append(detail,actions);
    box.append(card);
  }
}
function renderLiveDispatch(jobs,workers){
  const box=$('live-dispatch');if(!box)return;
  const merged=[];const seen=new Set();
  for(const w of Array.isArray(workers)?workers:[]){
    if(!['running','pending'].includes(w.state))continue;
    seen.add(w.id);
    merged.push({id:w.id,route:w.route??w.pool??'worker',model:w.requestedModel??w.reportedModel??'',role:w.role??'子代理',state:'running'});
  }
  for(const j of Array.isArray(jobs)?jobs:[]){
    if(seen.has(j.id))continue;
    merged.push(j);
  }
  const activeOrRecent=merged.filter(j=>j.state==='running'||(j.finishedAt&&Date.now()-j.finishedAt<120000));
  if(!activeOrRecent.length){box.hidden=true;box.replaceChildren();return;}
  box.replaceChildren();box.hidden=false;
  box.append(node('p','即時派工看板','live-steps-title'));
  const cards=node('div','','dispatch-cards');
  const badge={running:'執行中',completed:'已完成',failed:'失敗'};
  for(const j of activeOrRecent.slice(-6)){
    const card=node('span','','dispatch-card dispatch-'+(j.state??'running'));
    const label=`${j.role||'工單'} · ${j.route}${j.model?'（'+j.model.split('/').pop()+'）':''} · ${badge[j.state]??j.state}${j.reason?'：'+j.reason:''}`;
    card.textContent=label;
    cards.append(card);
  }
  box.append(cards);
}
function renderLiveSteps(steps){
  const box=$('live-steps');if(!box)return;
  const list=Array.isArray(steps)?steps:[];
  if(!list.length){box.hidden=true;box.replaceChildren();return;}
  box.replaceChildren();box.hidden=false;
  const doneCount=list.filter(s=>s.status==='done').length;
  box.append(node('p',`任務進度（${doneCount}/${list.length}）`,'live-steps-title'));
  const ul=document.createElement('ul');
  const icon={done:'✓',in_progress:'●',pending:'○',failed:'✕'};
  for(const step of list){
    const li=node('li','','live-step live-step-'+(step.status??'pending'));
    li.append(node('span',icon[step.status]??'○'),node('span',String(step.title??'')));
    ul.append(li);
  }
  box.append(ul);
}
function clearOutputs(close=false){
  outputReadEpoch++;outputEpoch++;outputRequest++;outputRenderKey='';$('output-files-list').replaceChildren();$('workspace-diffs-list')?.replaceChildren?.();$('output-files-status').textContent='';
  if(close)$('output-files').open=false;
}
const readOutputs=coalescedRead(()=>JSON.stringify([readContext(),outputReadEpoch]),loadOutputsOnce);
function loadOutputs(){if(!current||!$('output-files').open)return Promise.resolve();return readOutputs();}
async function loadOutputsOnce(currentOwner){
  if(!current||!$('output-files').open)return;
  const ticket=++outputRequest,session=sessionEpoch,conversation=selectedConversation;
  const owns=()=>currentOwner()&&ticket===outputRequest&&session===sessionEpoch&&conversation===selectedConversation&&$('output-files').open;
  try{
    const page=await api('outputs',undefined,false,owns);if(!owns())return;
    const files=page?.enabled&&Array.isArray(page.items)?page.items:[],key=JSON.stringify(files);
    $('output-files-status').textContent=!page?.enabled?'這段對話尚未提供可下載的文件。':!files.length?'目前還沒有交付檔案。請在對話中交代要整理或製作的文件；完成後會列在這裡。':'';
    if(key===outputRenderKey)return;outputRenderKey=key;const epoch=++outputEpoch,list=$('output-files-list');list.replaceChildren();
    for(const file of files){
      if(!/^artifact-[a-f0-9]{64}$/.test(file.publicationId)||!/^[a-f0-9]{64}$/.test(file.fileId)||
        !/^[a-f0-9]{64}$/.test(file.sha256)||typeof file.name!=='string'||typeof file.path!=='string'||!Number.isSafeInteger(file.byteLength)||file.byteLength<0)continue;
      const row=node('div','','output-file'),label=node('p',file.path),result=node('p','','subtle');result.setAttribute('role','status');
      const control=button('下載 '+file.name,async()=>{
        if(epoch!==outputEpoch||session!==sessionEpoch||conversation!==selectedConversation)return;
        control.disabled=true;result.textContent='正在確認檔案…';
        try{
          const query=new URLSearchParams({publicationId:file.publicationId,fileId:file.fileId}),response=await fetch(apiUrl('outputs/download?'+query),{credentials:'same-origin'});
          if(epoch!==outputEpoch||session!==sessionEpoch||conversation!==selectedConversation)return;
          if(!response.ok){if(response.status===401){showLogin();return;}throw Error('output-unavailable');}
          const blob=await response.blob();
          if(epoch!==outputEpoch||session!==sessionEpoch||conversation!==selectedConversation)return;
          if(response.headers.get('X-Mira-Content-SHA256')!==file.sha256||blob.size!==file.byteLength)throw Error('output-changed');
          const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=file.name;
          try{document.body.append(link);link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
          result.textContent='已交給瀏覽器下載。';
        }catch{
          if(epoch===outputEpoch&&session===sessionEpoch&&conversation===selectedConversation)result.textContent='目前無法下載。檔案或來源可能已更新，請重新查看成果。';
        }finally{control.disabled=false;}
      });
      row.append(label,control,result);list.append(row);
    }
    if($('workspace-diffs')?.open)void loadWorkspaceDiffs();
  }catch{
    if(owns()){outputEpoch++;outputRenderKey='';$('output-files-list').replaceChildren();$('output-files-status').textContent='成果清單暫時無法讀取，請重新查看。';}
  }
}
async function loadWorkspaceDiffs(){
  const diffsBox=$('workspace-diffs-list');if(!diffsBox)return;
  const session=sessionEpoch,conversation=selectedConversation,owns=()=>session===sessionEpoch&&conversation===selectedConversation;
  diffsBox.replaceChildren(node('p','正在載入異動對照…','subtle'));
  try{
    const diffPage=await api('workspace-diffs',undefined,false,owns);
    if(!owns())return;
    diffsBox.replaceChildren();
    if(!diffPage?.enabled||!Array.isArray(diffPage.items)||!diffPage.items.length){
      diffsBox.append(node('p','這段對話目前沒有工作區檔案異動紀錄。','subtle'));return;
    }
    for(const d of diffPage.items){
      const card=document.createElement('details');card.className='diff-card';
      const sum=document.createElement('summary');
      sum.append(node('span',d.path),node('span','+'+(d.diff?.added??0),'diff-stat-add'),node('span','-'+(d.diff?.removed??0),'diff-stat-del'));
      card.append(sum);
      const pre=node('div','','diff-view');
      for(const line of d.diff?.lines??[]){
        const prefix=line.kind==='add'?'+ ':line.kind==='del'?'- ':'  ';
        pre.append(node('div',prefix+line.text,'diff-line diff-'+line.kind));
      }
      if(d.diff?.truncated)pre.append(node('div','…（內容過長已截斷）','subtle'));
      card.append(pre);
      if(d.restorable){
        const restoreStatus=node('p','','subtle');
        const restoreBtn=button('還原成修改前',async()=>{
          if(!confirm('確定要把 '+d.path+' 還原成修改前的版本？（目前內容也會先自動備份，不會遺失）'))return;
          restoreBtn.disabled=true;restoreStatus.textContent='正在還原…';
          try{await api('workspace-restore',{writeId:d.writeId,path:d.path,expectedCurrentHash:d.currentSha256});notice('已還原 '+d.path+'。');await loadWorkspaceDiffs();}
          catch(e){restoreStatus.textContent=e.message;restoreBtn.disabled=false;}
        });
        card.append(restoreBtn,restoreStatus);
      }
      diffsBox.append(card);
    }
  }catch{if(owns())diffsBox.replaceChildren(node('p','異動對照暫時無法讀取。','subtle'));}
}
$('output-files').addEventListener('toggle',()=>{
  if($('output-files').open){
    if(presentation.mobile()&&$('input-files')?.open)$('input-files').open=false;
    void loadOutputs();
  }else clearOutputs();
  presentation.resizeComposer();
});
$('input-files')?.addEventListener?.('toggle',()=>{
  if($('input-files').open&&presentation.mobile()&&$('output-files')?.open)$('output-files').open=false;
  presentation.resizeComposer();
});
if($('workspace-diffs'))$('workspace-diffs').addEventListener('toggle',()=>{if($('workspace-diffs').open)void loadWorkspaceDiffs();});
$('output-files-refresh').onclick=()=>void loadOutputs();
// Opening the panel refreshes quota that is more than 30 minutes old (owner 2026-12-02: the 11/17 numbers were still shown).
$('work-details').addEventListener('toggle',()=>{
  const quota=current?.resources?.providerUsage;
  if($('work-details').open&&quota&&quotaAgeMs(quota)>30*60000&&!$('provider-usage-refresh').disabled)void $('provider-usage-refresh').onclick();
});
$('provider-usage-refresh').onclick=async()=>{
  if(!current||!csrf||quotaRefreshing||$('provider-usage-refresh').disabled)return;
  const owner=readContext();quotaRefreshing=true;$('provider-usage-refresh').disabled=true;
  try{await api('provider-usage/refresh',{},false,()=>owner===readContext());if(owner===readContext())await refresh();}
  catch(e){if(owner===readContext())error(e.message);}
  finally{quotaRefreshing=false;if(owner===readContext()&&current)renderResources(current.resources,current);}
};
function renderDiscussionRecords(region,state){
  if(!Array.isArray(state?.discussions)||!state.discussions.length)return;
  const vendor=f=>f==='anthropic'?'Claude':f==='openai'?'OpenAI':f==='google'?'Gemini':f==='local'?'本機模型':f==='other'?'其他廠商':'不確定';
  const part=node('details','','resource-group');part.append(node('summary','討論紀錄（'+state.discussions.length+'）'));
  for(const d of [...state.discussions].reverse()){
    const box=node('details','','discussion-record');
    const chosen=d.selected?`選了 ${d.selected.label}（${vendor(d.selected.vendor)}）`:'尚未選定';
    box.append(node('summary',`${String(d.question??'').slice(0,60)}：${chosen}`));
    if(d.reason)box.append(node('p','為什麼討論：'+d.reason,'subtle'));
    const entries=(title,list)=>{box.append(node('h4',title));
      for(const e of list??[]){const who=(e.label?e.label:'—')+(e.vendor?`（${vendor(e.vendor)} ${e.model??''}）`:'');
        if('missing' in e){box.append(node('p',`${who}：沒有回答（${e.missing}）`,'subtle'));continue;}
        box.append(node('p',who+(e.changed===true?'（改變立場）':e.changed===false?'（維持立場）':'')),node('pre',e.answer??''));}};
    entries('第一輪（各自獨立）',d.round1);
    if(d.critique){box.append(node('p','爭議點：'+(d.critique.conflicts??[]).join('；'),'subtle'));entries('互評後',d.critique.entries);}
    if(d.selected)box.append(node('p','Mira 選擇的理由：'+(d.selected.reason??'')));
    part.append(box);
  }
  region.append(part);
}
function renderPermissionAudit(region,state,open){
  const entries=state?.permissionAudit;
  if(!entries?.length)return;
  const decisions={allow:'放行',ask:'需核准',deny:'禁止'};
  const outcomes={success:'完成',denied:'已拒絕',timeout:'逾時',aborted:'已中止','approval-unavailable':'無法請求核准',error:'失敗'};
  const part=node('details','','resource-group');
  part.dataset.permissionAudit=state.workId;part.open=open;
  part.append(node('summary','權限紀錄（'+entries.length+'）'));
  for(const e of [...entries].reverse()){
    const row=node('p','');
    row.append(node('strong',e.tool+' · '+e.tier+' · '+(decisions[e.decision]??e.decision)+' · '+(outcomes[e.outcome]??e.outcome)),
      node('br',''),node('span',e.target));
    if(e.cwd)row.append(node('br',''),node('span','工作目錄：'+e.cwd,'subtle'));
    row.append(node('br',''),node('span',e.reason+' · '+agoText(e.at),'subtle'));
    part.append(row);
  }
  region.append(part);
}
// A poll that left before a save can return the older value; the saved value wins for that conversation until a
// later poll confirms it.
let runningSince;
/** 「（已 1 分 20 秒）」 after the first 20 seconds; nothing before, so a quick reply shows no clock. */
function waited(since,now=Date.now()){
  const s=Math.floor((now-since)/1000);if(s<20)return '';
  const m=Math.floor(s/60),r=s%60;return `（已 ${m?`${m} 分${r?` ${r} 秒`:''}`:`${s} 秒`}）`;
}
let modesBusy=false,savedModes=null,modesEpoch=0;
const PERMISSION_MODE_LABELS={plan:'唯讀規劃',default:'標準','full-auto':'全自動'};
const MODE_SAID={
  privacy:['隱私模式關了：交給雲端模型時，可以帶上完整的前因後果。','隱私模式開了：交給雲端模型時只帶需要的部分，名字和個資會換成代號。'],
  discussion:['討論模式關了：不會請三家模型一起討論。','討論模式開了：遇到值得的問題，Mira 會請三家模型各自回答，再依證據選一個。'],
  permissionMode:{
    plan:'已切換為唯讀規劃模式。只允許讀取核准範圍內的檔案，禁止改檔與執行指令。',
    default:'已切換為標準模式。版控內改檔與一般測試可直接執行，需要確認的操作會顯示確認卡。',
    'full-auto':'已切換為全自動模式。多數操作可直接執行，高風險操作仍會封鎖。'
  }};
function renderModes(state,issued=0){
  const group=$('conversation-modes');let m=state?.modes;group.hidden=!m||!state?.conversationId;if(group.hidden)return;
  // Only a poll sent after the save may replace the saved value (it confirms it, or another device changed it since).
  if(savedModes&&savedModes.conversationId===state.conversationId){
    if(issued>=savedModes.epoch)savedModes=null;else m=state.modes=savedModes.modes;}
  if(modesBusy)return;
  $('mode-privacy').checked=m.privacy===true;$('mode-discussion').checked=m.discussion===true;
  const select=$('mode-permission'),mainIsLocal=(state?.resources?.main?.provider??current?.resources?.main?.provider)==='local-openai';
  const rawMode=m.permissionMode??state?.permissionMode??state?.defaultPermissionMode??'default';
  if(select.dataset.localMain!==String(mainIsLocal)){
    select.dataset.localMain=String(mainIsLocal);
    select.title=mainIsLocal?'本機主模型最高只能使用「標準」模式，「全自動」已停用。':'切換這段對話的權限模式';
    select.replaceChildren(...Object.entries(PERMISSION_MODE_LABELS).map(([value,label])=>{
      const option=document.createElement('option');option.value=value;
      option.disabled=mainIsLocal&&value==='full-auto';option.textContent=option.disabled?'全自動（本機停用）':label;
      return option;
    }));
  }
  select.value=mainIsLocal&&rawMode==='full-auto'?'default':rawMode;
}
async function saveModes(key){
  if(!current?.conversationId||modesBusy)return;modesBusy=true;
  const conversationId=current.conversationId,select=$('mode-permission');select.disabled=true;
  if(key==='permissionMode')error('');
  const box=$(key==='privacy'?'mode-privacy':'mode-discussion');
  try{const saved=await api('conversations/modes',{conversationId,[key]:key==='permissionMode'?select.value:box.checked});
    if(current?.conversationId!==saved.conversationId)return;
    const modes={...current.modes};
    for(const field of ['privacy','discussion','permissionMode'])if(saved[field]!==undefined)modes[field]=saved[field];
    current.modes=modes;
    if(saved.permissionMode!==undefined)current.permissionMode=saved.permissionMode;
    savedModes={conversationId,modes,epoch:++modesEpoch};
    // Phones show no hover text, so the switch says in words what it just did.
    notice(MODE_SAID[key][key==='permissionMode'?modes.permissionMode:Number(modes[key]===true)]);}
  catch(e){if(current?.conversationId===conversationId)error('模式沒有存成功，已還原。');}
  finally{modesBusy=false;select.disabled=false;renderModes(current);}
}
$('mode-privacy').onchange=()=>void saveModes('privacy');$('mode-discussion').onchange=()=>void saveModes('discussion');
$('mode-permission').onchange=()=>void saveModes('permissionMode');
function renderRoutedContext(context){
  const region=$('routed-context');region.replaceChildren();region.hidden=!context;if(!context)return;
  region.append(node('h2','轉交時帶入的前文'));
  if(context.status!=='current')region.append(node('p','原先帶入的來源前文已無法使用。請補充目前仍有效的條件，讓 Mira 確認後再繼續。'));
  else if(!context.turns?.length)region.append(node('p','這次只帶入當前要求，沒有附帶先前訊息。','subtle'));
  else{
    region.append(node('p','以下是轉交時選入的使用者原話。','subtle'));
    for(const [index,turn] of context.turns.entries()){
      const quote=node('div','','routed-context-turn');
      quote.append(node('h3','你說的前文 '+(index+1)),node('pre',turn.text));
      if(turn.sourceConversationId)quote.append(button('查看這則原話的對話',()=>void switchConversation(turn.sourceConversationId)));
      region.append(quote);
    }
  }
  if(context.sourceConversationId)region.append(button('回到來源對話',()=>void switchConversation(context.sourceConversationId)));
}
// The Main selector below the composer restarts the host; the page reconnects and reports the result.
let mainRoutes=null,mainRoutesAt=0,mainRoutesLoading;
const SWITCH_KEY='mira-main-switch';
function readSwitch(){try{return JSON.parse(localStorage.getItem(SWITCH_KEY)??'null');}catch{return null;}}
function writeSwitch(value){try{if(value)localStorage.setItem(SWITCH_KEY,JSON.stringify(value));else localStorage.removeItem(SWITCH_KEY);}catch{}}
// Gemini and OpenAI list their models; the owner picks the model and the effort, then presses 切換
// (owner 2026-12-07: 「讓人家自己選…做在可選擇的視窗」).
const EFFORT_NAMES={off:'不思考',low:'思考：低',medium:'思考：中',high:'思考：高',xhigh:'思考：很高',max:'思考：最高'};
function routeOption(value,text){const option=document.createElement('option');option.value=value;option.textContent=text;return option;}
function choicesOf(item){
  const list=[...(item?.choices??[])];
  // A Main pinned to a model that is no longer the newest stays visible while it is in use.
  if(item?.state==='current'&&list.length&&item.model&&!list.some(c=>c.model===item.model))
    list.unshift({model:item.model,label:item.model,note:'目前使用',efforts:item.effort?[item.effort]:[]});
  return list;
}
function selectedRoute(){
  const [id,model]=$('main-route-select').value.split('|');
  const item=mainRoutes?.items?.find(entry=>entry.id===id);
  return {item,choice:model?choicesOf(item).find(c=>c.model===model)??null:null};
}
function renderEffort(keep){
  const effort=$('main-effort-select'),apply=$('main-apply'),{item,choice}=selectedRoute();
  effort.hidden=!choice;
  if(choice){
    const preferred=keep??(choice.efforts.includes(item.effort)?item.effort:choice.efforts.includes('medium')?'medium':choice.efforts[0]);
    effort.replaceChildren(...choice.efforts.map(e=>{const o=routeOption(e,EFFORT_NAMES[e]??e);o.selected=e===preferred;return o;}));
  }
  const changed=!!item&&item.state!=='loading'&&(item.state!=='current'||!!choice&&(choice.model!==item.model||effort.value!==item.effort));
  apply.hidden=!changed;apply.disabled=effort.disabled=$('main-route-select').disabled;
}
function renderMainRoutes(){
  const box=$('main-route'),select=$('main-route-select');
  // Keep a pick the owner has not applied yet when the list is redrawn.
  const pending=!$('main-apply').hidden?{value:select.value,effort:$('main-effort-select').value}:null;
  // Reading every route's quota takes a few seconds: show the current Main at once and the others when they arrive.
  const main=current?.resources?.main,loading=!mainRoutes&&main;
  const items=mainRoutes?.items??(loading?[{id:'',label:MAIN_NAMES[main.provider]??main.provider,state:'current'},{id:'loading',label:'正在讀取其他選項…',state:'loading'}]:[]);
  box.hidden=items.length<2;if(box.hidden)return;
  const usable=new Set(['current','available']);
  select.replaceChildren(...items.map(item=>{
    const unusable=!usable.has(item.state)&&item.state!=='loading',choices=choicesOf(item);
    if(!choices.length){
      const option=routeOption(item.id,item.label+(unusable?'（不能用）':''));option.disabled=!usable.has(item.state);
      option.selected=item.state==='current';option.title=item.reason??'';return option;
    }
    // A long list (OpenRouter) comes in vendor groups; the others are one group per route.
    const groups=new Map();for(const c of choices){const key=c.group??'';(groups.get(key)??groups.set(key,[]).get(key)).push(c);}
    return [...groups].map(([name,list])=>{
      const group=document.createElement('optgroup');group.label=item.label+(name?' '+name:'')+(unusable?'（不能用）':'');
      group.append(...list.map(c=>{const option=routeOption(item.id+'|'+c.model,(name?c.label:item.label+' '+c.label)+(c.note?'（'+c.note+'）':''));
        option.disabled=unusable;option.selected=item.state==='current'&&c.model===item.model;option.title=item.reason??'';return option;}));
      return group;});}).flat());
  select.title=items.map(item=>item.label+'：'+(item.state==='current'?'使用中':item.reason??'')).join('\n');
  select.disabled=!!readSwitch()||busy;
  if(pending&&Array.from(select.options??[]).some(o=>o.value===pending.value&&!o.disabled)){select.value=pending.value;renderEffort(pending.effort);}
  else renderEffort();
}
async function loadMainRoutes(force=false){
  if(!csrf||!current)return;
  if(!force&&(mainRoutesLoading||Date.now()-mainRoutesAt<5*60000))return mainRoutesLoading;
  const owner=readContext();
  mainRoutesLoading=(async()=>{
    try{const value=await api('main-routes',undefined,true,()=>owner===readContext());mainRoutes=value;mainRoutesAt=Date.now();}
    catch(e){if(e.code==='main-routes-disabled'){mainRoutes={items:[]};mainRoutesAt=Date.now();}}
    finally{mainRoutesLoading=undefined;}
    const pendingSwitch=readSwitch(),last=mainRoutes?.last;
    if(pendingSwitch&&last&&Date.parse(last.at)>=pendingSwitch.at&&last.state!=='switching'){
      writeSwitch(null);
      const label=pendingSwitch.label;
      notice(last.state==='running'?'已切換到 '+label+'。':last.state==='restored'?label+' 沒能啟動，已換回原本的主模型。':'沒有切換：'+(last.error??'原因不明')+'。');
    }else if(pendingSwitch){
      // The new host can answer before the switch helper writes its last line: look again shortly, for up to five minutes.
      if(Date.now()-pendingSwitch.at<5*60000)setTimeout(()=>void loadMainRoutes(true),5000);
      else{writeSwitch(null);notice('不確定切換有沒有完成，請看輸入列下方的主模型。');}
    }
    renderMainRoutes();
  })();
  return mainRoutesLoading;
}
$('main-route-select').addEventListener('change',()=>renderEffort());
$('main-effort-select').addEventListener('change',event=>renderEffort(event.target.value));
$('main-apply').addEventListener('click',async()=>{
  const select=$('main-route-select'),{item,choice}=selectedRoute(),route=item?.id,effort=choice?$('main-effort-select').value:undefined;
  if(!item)return;
  const name=item.label+(choice?' '+choice.label+'（'+(EFFORT_NAMES[effort]??effort)+'）':'');
  if(!confirm('切換到 '+name+'？Mira 會重新啟動，'+(item.id==='local'?'要叫醒本機模型，大約要等十幾秒到一分鐘':'大約半分鐘')+'，頁面會自己接回來。'+(item.id==='openrouter'?' OpenRouter 每次呼叫都照用量收費，Mira 每月有花費上限。':''))){renderMainRoutes();return;}
  select.disabled=true;$('main-apply').disabled=true;
  try{
    const result=await api('main-route',choice?{route,model:choice.model,effort}:{route});
    if(!result.ok){notice('沒有切換：'+result.reason);renderMainRoutes();return;}
    writeSwitch({route,label:name,at:Date.now()});
    notice('正在切換到 '+name+'，Mira 重新啟動中，頁面會自己接回來。');
  }catch(e){notice('沒有切換：'+e.message);renderMainRoutes();}
});
function closeWorkDetails(){$('work-details').open=false;$('work-details-toggle').focus();}
$('close-work-details').onclick=closeWorkDetails;
$('work-details').addEventListener('keydown',event=>{if(event.key==='Escape'&&$('work-details').open){event.preventDefault();closeWorkDetails();}});
const readState=coalescedRead(readContext,refreshOnce);
function refresh(){if(!csrf||!current)return Promise.resolve();return readState();}
async function refreshOnce(owns){
  const issued=modesEpoch;
  const state=await api('state',undefined,false,owns);if(!owns())return;current=state;inputFiles.update(state.inputFiles);renderResources(state.resources,state);renderApprovals(state.pendingApprovals);renderLiveDispatch(state.liveDispatches,state.workers);renderLiveSteps(state.liveSteps);renderModes(state,issued);
  renderContextStatus(state.contextStatus);
  observeSearchSource(state.sourceCursor);
  const settled=state.inputs.filter(item=>!['queued','running'].includes(item.state)).length;
  if(memoryOpen&&lastSettled!==undefined&&settled!==lastSettled&&$('memory-detail').hidden)void browseMemory();
  lastSettled=settled;
  // A title the model wrote since the list loaded.
  const listed=conversations.get(state.conversationId);
  if(listed&&state.title&&listed.title!==state.title&&!$('conversation-query').value.trim()&&!trashView)void loadConversations();
  renderProject(state);$('message').disabled=!!state.trashed;$('send').disabled=busy||!!state.trashed;renderRoutedContext(state.routedContext);
  if(!onSidePage())$('view-title').textContent=state.title??'工作對話';
  for(const item of state.inputs)accept(item);render();
  const queued=state.inputs.some(item=>item.state==='queued');
  const activeRoutes=(state.routes??[]).filter(route=>!route.paused&&['queued','running'].includes(route.state));
  const pausedRoutes=(state.routes??[]).some(route=>route.paused&&['queued','running'].includes(route.state));
  const routeProgress=activeRoutes.some(route=>route.state==='running')?'轉交的專案工作正在執行':activeRoutes.length?'轉交的專案工作已排隊':pausedRoutes?'轉交的專案工作已暫停，請前往轉交後的對話查看':'';
  // How long this turn has been running, as seen by this page (owner 2026-11-28: show progress while waiting).
  const runKey=state.conversationId??state.workId;
  if(state.running){if(runningSince?.key!==runKey)runningSince={key:runKey,at:Date.now()};}else runningSince=undefined;
  const sourceProgress=state.paused?'來源對話已暫停':state.running?(state.localModel==='starting'?'正在叫醒 Mira…（大約要等十幾秒到一分鐘）':'Mira 正在處理'+waited(runningSince.at)):state.active?.stopped?.nextAction==='follow-up'?'上一輪已停止，可接續':!$('execution-status').hidden?'請先處理使用上的限制':queued?'工作已排隊':'';
  const activeWorkers=(state.workers??[]).filter(worker=>worker.state==='running').length;
  const unknownWorkers=(state.workers??[]).filter(worker=>worker.state==='unconfirmed');
  const poolHolds=(state.poolRecoveryWorkers??[]).filter(worker=>worker.category==='result-unknown');
  const heldPools=new Set(poolHolds.map(worker=>worker.pool));
  const workerProgress=[activeWorkers?`${activeWorkers} 個幫手 AI 執行中`:'',unknownWorkers.length?
    `${unknownWorkers.length} 個幫手 AI 的結果待確認${unknownWorkers.some(worker=>worker.reason==='timeout')?'（含逾時）':''}`:'',
    heldPools.size?`${heldPools.size} 個幫手 AI 通道待解鎖${poolHolds.every(worker=>worker.crossConversation)?'（其他對話）':''}`:''].filter(Boolean).join('；');
  $('progress').textContent=[sourceProgress,workerProgress,routeProgress].filter(Boolean).join('；')||'對話紀錄已載入';
  $('runtime-info').textContent='';
  renderReminders(state.reminders);renderWelcome(state.diary);
  if(state.localModel==='stopped')$('runtime-info').textContent+=' Mira 先休息了，顯示卡已經讓出來；傳訊息就會叫醒她，大約要等十幾秒到一分鐘。';
  else if(state.localModel==='failed')$('runtime-info').textContent+=' 上次叫醒 Mira 沒成功；再傳一次訊息會重試。';
  $('stop').hidden=!((!state.paused&&(state.running||queued))||activeRoutes.length);
  $('resume').hidden=!state.paused;$('connection').textContent='已連線';void loadOutputs();return state;
}
async function connected(){
  const epoch=sessionEpoch,issued=modesEpoch;let state;
  try{state=await api('state');}catch(e){if(e.code!=='conversation-not-found'||!selectedConversation)throw e;
    selectedConversation='';localStorage.removeItem('mira-conversation');state=await api('state');}
  if(epoch!==sessionEpoch)return;current=state;renderResources(state.resources,state);renderApprovals(state.pendingApprovals);renderLiveDispatch(state.liveDispatches,state.workers);renderLiveSteps(state.liveSteps);renderModes(state,issued);renderRoutedContext(state.routedContext);storageKey='mira-pending:'+state.workId;
  renderContextStatus(state.contextStatus);
  selectedConversation=state.conversationId??'';inputFiles.bind(state);
  try{pending=JSON.parse(localStorage.getItem(storageKey)??'null')??undefined;}catch{pending=undefined;}
  rerunOf=pending?.rerunOf??localStorage.getItem('mira-rerun:'+state.workId)??undefined;
  $('message').value=pending?.message??localStorage.getItem('mira-draft:'+state.workId)??'';
  items.clear();for(const item of state.inputs)accept(item);draft();render();
  $('connecting').hidden=true;$('login').hidden=true;$('workspace').hidden=false;$('code').value='';error('');wasConnected=true;
  if(state.mainRoutesEnabled){renderMainRoutes();void loadMainRoutes(!!readSwitch());}else $('main-route').hidden=true;
  events?.close();events=new EventSource('/api/events'+(selectedConversation?'?conversation='+encodeURIComponent(selectedConversation):''));
  const sourceConversation=selectedConversation;let allowRouteFollow=true;
  events.addEventListener('update',event=>{
    if(epoch!==sessionEpoch||sourceConversation!==selectedConversation)return;
    const update=JSON.parse(event.data),item=update.data,previous=items.get(item.id);
    if(update.kind==='source-invalidated')invalidateSearchViews();
    const latest=[...items.values()].sort((a,b)=>b.sequence-a.sequence)[0];
    const follow=allowRouteFollow&&update.kind==='routed'&&item.state==='routed'&&item.route?.conversationId&&
      previous&&['queued','running'].includes(previous.state)&&latest?.id===item.id&&
      !busy&&!pending&&!switching&&!creatingConversation&&!actionBusy&&!onSidePage()&&!presentation.isOpen()&&!$('work-details').open&&!$('message').value;
    const wasRunning=previous?.state==='running';
    accept(item);if(['answered','blocked','routed'].includes(item.state)&&(wasRunning||![...items.values()].some(it=>it.state==='running')))clearLiveDelta();render();$('connection').textContent='已連線';
    if(follow)void switchConversation(item.route.conversationId);
  });
  events.addEventListener('delta',event=>{
    if(epoch!==sessionEpoch||sourceConversation!==selectedConversation)return;
    try{
      const d=JSON.parse(event.data);
      if(d.kind==='delta-done'){if(!d.generationId||liveDelta.generationId===d.generationId)liveDelta.generationId='';return;}
      if(d.kind==='delta'&&typeof d.text==='string'){
        if(d.reset||(d.generationId&&liveDelta.generationId&&liveDelta.generationId!==d.generationId)||(!liveDelta.generationId&&(liveDelta.thinking||liveDelta.text))){
          liveDelta={generationId:d.generationId??'',thinking:'',text:''};
        }else if(d.generationId&&!liveDelta.generationId){
          liveDelta.generationId=d.generationId;
        }
        if(d.channel==='thinking'){liveDelta.thinking+=d.text;renderLiveDelta();}
        else if(d.channel==='text'){liveDelta.text+=d.text;renderLiveDelta();}
      }
    }catch{}
  });
  events.addEventListener('steps',event=>{
    if(epoch!==sessionEpoch||sourceConversation!==selectedConversation)return;
    try{renderLiveSteps(JSON.parse(event.data));}catch{}
  });
  events.addEventListener('dispatch',event=>{
    if(epoch!==sessionEpoch||sourceConversation!==selectedConversation)return;
    try{renderLiveDispatch(JSON.parse(event.data),current?.workers);}catch{}
  });
  events.addEventListener('approvals',event=>{
    if(epoch!==sessionEpoch||sourceConversation!==selectedConversation)return;
    try{renderApprovals(JSON.parse(event.data));}catch{}
  });
  events.onopen=()=>{if(epoch===sessionEpoch&&sourceConversation===selectedConversation){$('connection').textContent='已連線';pollRefresh();if(readSwitch()&&current?.mainRoutesEnabled)void loadMainRoutes(true);}};events.onerror=()=>{allowRouteFollow=false;if(epoch===sessionEpoch&&sourceConversation===selectedConversation)disconnected();};
  await refresh();
  if(epoch!==sessionEpoch)return;
  $('conversation-navigation').hidden=!state.conversationsEnabled;
  presentation.resizeComposer();
  if(projectsEnabled)projectLoading=loadProjects();
  try{$('new-chat').textContent=sessionStorage.getItem('mira-new-chat-request')?'重試建立對話':'新增對話';}catch{}
  if(state.conversationsEnabled){
    await loadConversations();if(epoch!==sessionEpoch)return;
    try{const {branch}=await api('conversations/branch');if(epoch!==sessionEpoch)return;
      if(branch&&!branch.activatedRequestId&&!pending&&localStorage.getItem('mira-draft:'+state.workId)===null){
        $('message').value=branch.draftText;saveDraft();draft();notice('已取回另開那一段的草稿，編輯後再送出。');}
      if(sessionStorage.getItem('mira-branch-request:'+selectedConversation))notice('上次另開一段的結果還沒確認，請按原訊息的「從這裡另開一段」取回同一筆結果。');
    }catch(e){if(epoch===sessionEpoch)error(e.message);}
  }
}

function clearProjects(){
  projectsEnabled=false;projectLoading=undefined;projectCatalog=[];projectSelectionMade=false;projectRequest++;$('project-selector').hidden=true;
  $('new-chat-project').replaceChildren();$('new-chat-project').value='';
  $('current-project').textContent='';$('current-project').hidden=true;
}
function renderProject(state){
  if(state.projectsEnabled!==true)clearProjects();
  else{
    projectsEnabled=true;$('project-selector').hidden=false;
    if(!$('new-chat-project').children.length){const option=node('option','一般對話');option.value='';$('new-chat-project').append(option);}
  }
  $('current-project').textContent=state.trashed?'已移到垃圾桶，還原後可繼續':state.inputFiles?.policy?.documents?'這段對話可以附上 PDF 或文字檔':'這段對話可以附上文字檔';
  $('current-project').hidden=!projectsEnabled&&!state.trashed;
  $('start-pdf-chat').hidden=!projectsEnabled||!!state.inputFiles?.policy?.documents||projectCatalog.filter(p=>p.acceptsPdf===true).length!==1;
  const selected=projectCatalog.find(p=>p.id===$('new-chat-project').value);
  $('new-chat-help').textContent=selected?.acceptsPdf?'新對話可加入 PDF 與文字檔。':'新對話可加入文字檔。';
}
async function loadProjects(){
  const ticket=++projectRequest,epoch=sessionEpoch;
  try{const catalog=await api('projects');
    if(ticket!==projectRequest||epoch!==sessionEpoch||!projectsEnabled)return;
    projectCatalog=catalog.items;
    const select=$('new-chat-project'),selected=select.value,options=[node('option','一般對話')];options[0].value='';
    for(const project of catalog.items){const option=node('option',project.title);option.value=project.id;options.push(option);}
    select.replaceChildren(...options);
    const pdf=projectCatalog.filter(p=>p.acceptsPdf===true);
    select.value=!projectSelectionMade&&pdf.length===1?pdf[0].id:options.some(option=>option.value===selected)?selected:'';
    if(current)renderProject(current);
    return true;
  }catch(e){if(ticket===projectRequest&&epoch===sessionEpoch){projectLoading=undefined;error(e.message);}return false;}
}
$('new-chat-project').addEventListener('change',()=>{projectSelectionMade=true;if(current)renderProject(current);});
function newConversationRequest(){
  const saved=sessionStorage.getItem('mira-new-chat-request');
  if(saved){
    // Older clients stored a bare request key and always used the default project.
    if(!saved.startsWith('{'))return {clientRequestId:saved};
    let request;try{request=JSON.parse(saved);}catch{throw Error('建立對話的重試紀錄讀不到，請先查看有沒有這段對話。');}
    if(request&&typeof request.clientRequestId==='string'&&(!('projectId' in request)||typeof request.projectId==='string'))return request;
    throw Error('建立對話的重試紀錄讀不到，請先查看有沒有這段對話。');
  }
  const request={clientRequestId:crypto.randomUUID()};
  if(projectsEnabled&&$('new-chat-project').value)request.projectId=$('new-chat-project').value;
  sessionStorage.setItem('mira-new-chat-request',JSON.stringify(request));return request;
}
/** The plain list (no search, not the trash) is grouped by when each conversation began, newest first. */
function startOfDay(time){const day=new Date(time);day.setHours(0,0,0,0);return day.getTime();}
const conversationGroups=['今天','這週','更早'];
/** Index into conversationGroups, or -1 when the conversation has no message yet. */
function conversationGroup(chat,now=Date.now()){
  if(typeof chat.startedAt!=='number')return -1;
  const today=startOfDay(now);return chat.startedAt>=today?0:chat.startedAt>=today-6*86400000?1:2;
}
function conversationTime(chat,now=Date.now()){
  if(typeof chat.startedAt!=='number')return '';const at=new Date(chat.startedAt),today=startOfDay(now);
  if(chat.startedAt>=today)return String(at.getHours()).padStart(2,'0')+':'+String(at.getMinutes()).padStart(2,'0');
  if(chat.startedAt>=today-6*86400000)return '週'+'日一二三四五六'[at.getDay()];
  return (at.getMonth()+1)+'/'+at.getDate();
}
function renderConversations(){
  const query=$('conversation-query').value.trim();
  const list=$('conversation-list');list.replaceChildren();let matches=0,groupIndex=0,shownGroup='';
  const grouped=!query&&!trashView;
  // An unused conversation shows only while it is open, as the newest one (after pinned chats); leave it and it
  // drops out of the list.
  const all=[...conversations.values()],open=grouped?all.find(chat=>chat.blank&&chat.id===selectedConversation):undefined;
  const ordered=open?[...all.filter(chat=>chat.pinned),open,...all.filter(chat=>!chat.pinned&&chat!==open)]:all;
  for(const chat of ordered){
    if(chat.blank&&!trashView&&chat.id!==selectedConversation)continue;
    const row=button('',async()=>{await switchConversation(chat.id);if(selectedConversation===chat.id&&chat.match?.requestId)await showConversationMatch(chat.id,chat.match.requestId);});row.className='conversation-link';row.dataset.focusKey='conversation:'+chat.id;
    row.append(node('span',chat.title,'conversation-title'));
    const time=conversationTime(chat);if(time)row.append(node('span',time,'conversation-time'));
    if(chat.topic)row.append(node('span',chat.topic,'conversation-topic'));
    if(chat.pinned)row.append(node('span','已置頂','conversation-pin-label'));
    if(chat.match)row.append(node('span',({title:'名稱',message:'你的訊息',answer:'Mira 回答'}[chat.match.kind]??'命中')+'：'+chat.match.text,'conversation-snippet'));
    row.setAttribute('aria-pressed',String(chat.id===selectedConversation));row.title=chat.title;
    const entry=node('div','','conversation-row'),menu=node('details','','conversation-menu'),summary=node('summary','⋯');
    summary.setAttribute('aria-label','管理對話：'+chat.title);menu.append(summary);
    const actions=node('div','','conversation-menu-actions'),rowTrashed=trashView;
    const manageButton=button(rowTrashed?'還原對話':'移到垃圾桶',()=>{
      if(rowTrashed){void changeConversationTrash(chat,false);return;}
      actions.replaceChildren(node('p','移到垃圾桶後仍可還原。'),
        button('確認移到垃圾桶',()=>void changeConversationTrash(chat,true)),button('取消',()=>{menu.open=false;resetActions();summary.focus();}));
      actions.children[1]?.focus();actions.scrollIntoView?.({block:'nearest'});
     });
    const renameButton=button('重新命名',()=>{
      const label=node('label','對話名稱'),name=node('input','');name.value=chat.title;name.maxLength=240;name.setAttribute('aria-label','對話名稱');
      const hint=node('p','最多 120 字。'),cancel=button('取消',()=>{menu.open=false;resetActions();summary.focus();});
      hint.id='rename-hint-'+chat.id;hint.setAttribute('role','status');name.setAttribute('aria-describedby',hint.id);name.addEventListener('input',()=>name.removeAttribute?.('aria-invalid'));
      const save=button('儲存名稱',async()=>{
        if(save.disabled)return;
        const title=name.value.trim();if(!title||[...title].length>120){hint.textContent='請輸入 1–120 字的名稱。';name.setAttribute('aria-invalid','true');name.focus();return;}
        const epoch=sessionEpoch,auth=csrf;name.removeAttribute?.('aria-invalid');save.disabled=true;name.disabled=true;cancel.disabled=true;
        try{const result=await api('conversations/rename',{conversationId:chat.id,title,expectedTitle:chat.title});
          if(epoch!==sessionEpoch)return;
          conversations.set(chat.id,result);if(selectedConversation===chat.id&&current){current.title=result.title;if(!onSidePage())$('view-title').textContent=result.title;}
          await loadConversations();if(epoch!==sessionEpoch)return;restoreFocus($('conversation-list'),'conversation:'+chat.id,$('conversation-trash-toggle'));notice('對話名稱已更新。',{autoHideMs:3500});error('');
        }catch(e){
          if(epoch!==sessionEpoch){if(auth&&auth===csrf)await loadConversations();return;}
          const message=e.code?e.message:'暫時無法儲存名稱，已保留你的輸入，請再試一次。';hint.textContent=message;
          if(e.code==='conversation-title-changed'&&typeof e.currentTitle==='string'){
            chat.title=e.currentTitle;conversations.set(chat.id,chat);
            (row.querySelector('.conversation-title')??row).textContent=chat.title;row.title=chat.title;summary.setAttribute('aria-label','管理對話：'+chat.title);
            if(selectedConversation===chat.id&&current){current.title=chat.title;if(!onSidePage())$('view-title').textContent=chat.title;}
            hint.textContent='另一個頁面已改名為「'+chat.title+'」。你的輸入仍保留；再次儲存可套用。';
          }
          error(message);name.disabled=false;name.focus();
        }
        finally{save.disabled=false;name.disabled=false;cancel.disabled=false;}
      });
      name.addEventListener('keydown',event=>{if(event.isComposing||event.keyCode===229)return;if(event.key==='Enter'){event.preventDefault();void save.onclick();}else if(event.key==='Escape'&&!save.disabled){event.preventDefault();event.stopPropagation?.();cancel.onclick();}});
      const controls=node('div','','conversation-rename-actions');controls.append(save,cancel);
      label.append(name);actions.replaceChildren(label,hint,controls);name.focus();name.select?.();actions.scrollIntoView?.({block:'nearest'});
    });
    const pinButton=button(chat.pinned?'取消置頂':'置頂對話',async()=>{
      if(pinButton.disabled)return;pinButton.disabled=true;const epoch=sessionEpoch;
      try{await api('conversations/pin',{conversationId:chat.id,pinned:!chat.pinned});if(epoch!==sessionEpoch)return;
        await loadConversations();restoreFocus($('conversation-list'),'conversation:'+chat.id,$('conversation-query'));notice(chat.pinned?'已取消置頂。':'已置頂；手機與電腦共用。',{autoHideMs:3500});
      }catch(e){if(epoch===sessionEpoch)error(e.message);}finally{pinButton.disabled=false;}
    });
    function resetActions(){actions.replaceChildren(renameButton,pinButton,manageButton);}
    resetActions();menu.append(actions);menu.addEventListener('toggle',()=>{if(menu.open){actions.children[0]?.focus();actions.scrollIntoView?.({block:'nearest'});}});entry.append(row,menu);
    // Pinned conversations come first and carry their own label; the rest are newest first. A conversation with no
    // message yet stays in the group above it, and groups only move towards 更早, so each heading appears once, in order.
    if(grouped&&!chat.pinned){
      const own=conversationGroup(chat);if(own>groupIndex)groupIndex=own;const group=conversationGroups[groupIndex];
      if(group!==shownGroup){entry.dataset.group=group;shownGroup=group;}
    }
    list.append(entry);matches++;
  }
  $('conversation-trash-toggle').textContent=trashView?'返回對話列表':'垃圾桶';
  $('conversation-trash-toggle').removeAttribute?.('aria-pressed');
  const hasMore=nextConversationPage!==null;
  $('more-chats').hidden=!hasMore;
  $('conversation-search-status').textContent=(query
    ?matches?`已找到 ${matches} 個符合的對話。`
      :hasMore?'這一頁沒有命中，可按「更多對話」繼續搜尋。':searchUnavailable?'已查看過的內容裡沒有符合的。':'沒有符合的對話。請換個關鍵字或清除搜尋。'
    :`顯示已載入的 ${matches} 個對話。`)
    +(hasMore?' 可按「更多對話」載入較早的對話。':'')
    +(searchUnavailable?' 有些工作暫時讀不到回答，這些回答尚未納入搜尋；稍後可再搜尋。':'');
}
function clearConversationSearch(){
  clearTimeout(conversationSearchTimer);
  $('conversation-query').value='';void loadConversations();$('conversation-query').focus();
}
function scheduleConversationSearch(){
  clearTimeout(conversationSearchTimer);catalogRequest++;$('more-chats').disabled=true;
  $('conversation-search-status').textContent='正在搜尋對話…';
  conversationSearchTimer=setTimeout(()=>void loadConversations(),250);
}
$('conversation-query').addEventListener('input',event=>{if(!event.isComposing)scheduleConversationSearch();});
$('conversation-query').addEventListener('compositionend',scheduleConversationSearch);
$('conversation-clear').onclick=clearConversationSearch;
$('conversation-query').addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing){event.preventDefault();clearConversationSearch();}
});
async function loadConversations(more=false,targetTrash=trashView){
  clearTimeout(conversationSearchTimer);
  const ticket=++catalogRequest,epoch=sessionEpoch;
  $('more-chats').disabled=true;
  $('conversation-search-status').textContent='正在搜尋對話…';
  try{const page=await api('conversations?'+new URLSearchParams({q:$('conversation-query').value,...((more&&nextConversationPage!==null)?{cursor:String(nextConversationPage)}:{}),...(targetTrash?{trash:'true'}:{})}));
    if(ticket!==catalogRequest||epoch!==sessionEpoch)return;
    if(Number.isSafeInteger(page.sourceCursor)){
      if(searchSourceCursor!==undefined&&page.sourceCursor<searchSourceCursor){invalidateSearchViews();return;}
      if(searchSourceCursor!==undefined&&page.sourceCursor>searchSourceCursor)invalidateSearchViews(false);
      searchSourceCursor=page.sourceCursor;
    }
    trashView=targetTrash;if(!more)conversations.clear();for(const chat of page.items)conversations.set(chat.id,chat);
    searchUnavailable=(more?searchUnavailable:0)+(page.unavailableConversations??0);
    nextConversationPage=page.nextCursor??page.nextBefore??null;renderConversations();
  }catch(e){if(ticket===catalogRequest&&epoch===sessionEpoch){
    if(e.code==='conversation-search-changed'){conversations.clear();renderConversations();$('conversation-search-status').textContent='來源剛更新，請重新搜尋。';}
    else{$('conversation-search-status').textContent='搜尋未完成，請再試一次。';error(e.message);}
  }}
  finally{if(ticket===catalogRequest&&epoch===sessionEpoch)$('more-chats').disabled=false;}
}
function invalidateSearchViews(reload=true){
  searchMatchRequest++;const card=$('conversation-match'),wasOpen=!card.hidden;card.hidden=true;card.replaceChildren();
  for(const chat of conversations.values())delete chat.match;
  renderConversations();if(wasOpen)notice('來源已更新，請重新開啟搜尋原文。');
  if(reload&&$('conversation-query').value.trim())scheduleConversationSearch();
}
function observeSearchSource(cursor){
  if(!Number.isSafeInteger(cursor))return;
  if(searchSourceCursor!==undefined&&cursor>searchSourceCursor)invalidateSearchViews();
  searchSourceCursor=Math.max(searchSourceCursor??0,cursor);
}
async function showConversationMatch(conversationId,requestId){
  const ticket=++searchMatchRequest,epoch=sessionEpoch,card=$('conversation-match');card.hidden=false;card.replaceChildren(node('p','正在讀取原文…'));
  try{const item=await api('conversations/input?id='+encodeURIComponent(requestId));if(ticket!==searchMatchRequest||epoch!==sessionEpoch||selectedConversation!==conversationId)return;
    if(Number.isSafeInteger(item.sourceCursor)&&searchSourceCursor!==undefined&&item.sourceCursor<searchSourceCursor){invalidateSearchViews();return;}
    if(Number.isSafeInteger(item.sourceCursor)&&item.sourceCursor>(searchSourceCursor??0)){
      searchSourceCursor=item.sourceCursor;for(const chat of conversations.values())delete chat.match;renderConversations();
      if($('conversation-query').value.trim())scheduleConversationSearch();
    }
    card.replaceChildren(node('h3','搜尋命中（版本 '+item.revision+'）'),
      node('h4','你的訊息'),node('div',item.message,'search-original'));
    if(item.answer)card.append(node('h4','Mira 回答'),node('div',item.answer,'search-original'));
    card.append(button('關閉原文',()=>{card.hidden=true;card.replaceChildren();$('conversation-query').focus();}));
    selectTab(false);card.scrollIntoView?.({block:'start'});card.focus();
  }catch(e){if(ticket===searchMatchRequest&&epoch===sessionEpoch){card.replaceChildren(node('p',e.code==='conversation-search-changed'?'來源剛更新，請重新開啟原文。':e.message),button('關閉',()=>{card.hidden=true;}));}}
}
async function changeConversationTrash(chat,trashed){
  if(busy||switching||creatingConversation)return;
  try{saveDraft();const result=await api('conversations/trash',{conversationId:chat.id,trashed});
    await loadConversations();if(chat.id===selectedConversation)await refresh();
    notice(result.trashed?'已移到垃圾桶；可從左側垃圾桶還原。':'已還原對話。');$('conversation-trash-toggle').focus();
  }catch(e){error(e.message);}
}
$('conversation-trash-toggle').onclick=()=>void loadConversations(false,!trashView);
async function switchConversation(id){
  if(creatingConversation){error('正在建立對話，請等它完成後再切換。');return;}
  if(switching){if(id!==selectedConversation)error('正在切換對話，請稍候。');return;}
  if(busy){error('訊息仍在保存，請等保存結果確認後再切換。');return;}
  try{saveDraft();localStorage.setItem('mira-conversation',id);}catch{error('無法保存目前草稿，請先複製內容再切換。');return;}
  switching=true;sessionEpoch++;clearLiveDelta();clearPastedImages();closeBranchPreview();$('conversation-match').hidden=true;$('conversation-match').replaceChildren();inputFiles.clear();events?.close();selectedConversation=id;current=undefined;$('resource-status').replaceChildren();clearOutputs(true);renderRoutedContext();renderExecutionStatus();pending=undefined;rerunOf=undefined;items.clear();render();clearMemory();notice('');error('');
  $('current-project').textContent='';$('current-project').hidden=true;
  try{await connected();presentation.closeNavigation();}catch(e){error(e.message);}finally{switching=false;}
}
/** An unused conversation in the chosen project, if one is loaded; never while a create request awaits its result. */
function reusableConversation(){
  if(sessionStorage.getItem('mira-new-chat-request'))return undefined;
  const project=projectsEnabled?$('new-chat-project').value||'':'';
  for(const chat of conversations.values())if(chat.blank&&!trashView&&(chat.project?.id??'')===project)return chat;
  return undefined;
}
$('new-chat').onclick=async()=>{
  if(busy||switching||creatingConversation)return;
  if(!current){notice('正在連線，完成後就可以新增對話。');return;}
  const epoch=sessionEpoch;creatingConversation=true;$('new-chat').disabled=true;
  try{saveDraft();
    if(projectsEnabled&&!sessionStorage.getItem('mira-new-chat-request')&&!await (projectLoading??loadProjects()))throw Error('尚未取得新對話的文件能力，請稍後再試。');
    if(epoch!==sessionEpoch)return;
    const unused=reusableConversation();
    if(unused){creatingConversation=false;trashView=false;if(unused.id!==selectedConversation)await switchConversation(unused.id);else presentation.closeNavigation();$('message').focus();return;}
    const chat=await api('conversations',newConversationRequest());
    if(epoch===sessionEpoch){sessionStorage.removeItem('mira-new-chat-request');trashView=false;creatingConversation=false;await switchConversation(chat.id);}
  }catch(e){if(epoch===sessionEpoch){error(e.message);$('new-chat').textContent='重試建立對話';}}
  finally{creatingConversation=false;$('new-chat').disabled=false;try{if(!sessionStorage.getItem('mira-new-chat-request'))$('new-chat').textContent='新增對話';}catch{}}
};
$('start-idea').onclick=()=>{if($('message').dataset)$('message').dataset.ideaPrompt='1';$('message').placeholder='你在想什麼？從還沒整理好的念頭開始也可以。';$('message').focus();};
$('start-files').onclick=()=>{$('input-files').open=true;presentation.resizeComposer();$('input-file-picker').focus();};
$('start-continue').onclick=()=>{presentation.openNavigation?.();$('conversation-navigation').open=true;$('conversation-query').focus();};
$('start-pdf-chat').onclick=async()=>{
  const pdf=projectCatalog.filter(p=>p.acceptsPdf===true);if(pdf.length!==1)return;
  if(sessionStorage.getItem('mira-new-chat-request')){error('請先確認上次建立對話的結果，再開啟 PDF 對話。');return;}
  $('new-chat-project').value=pdf[0].id;projectSelectionMade=true;
  await $('new-chat').onclick();
  if(current?.inputFiles?.policy?.documents){$('input-files').open=true;presentation.resizeComposer();$('input-file-picker').focus();}
};
$('more-chats').onclick=()=>void loadConversations(true);
const SLASH_COMMANDS=[
  {cmd:'/discuss',usage:'/discuss ',desc:'開啟多模型匿名討論，比較各家獨立答案'},
  {cmd:'/plan',usage:'/plan ',desc:'計畫模式：先列步驟與風險，確認後才改檔'},
  {cmd:'/review',usage:'/review ',desc:'請不同廠商模型複審目前工作區與修改'},
  {cmd:'/compact',usage:'/compact',desc:'整理目前對話重點摘要，方便另開段落接續'},
];
let slashIndex=0,slashFiltered=[];
function renderSlashMenu(){
  const menu=$('slash-menu');if(!menu)return;
  const raw=$('message').value;
  if(!raw.startsWith('/')||/\s/.test(raw)){slashFiltered=[];menu.hidden=true;menu.replaceChildren();return;}
  const q=raw.toLowerCase();
  slashFiltered=SLASH_COMMANDS.filter(c=>c.cmd.startsWith(q));
  if(!slashFiltered.length){menu.hidden=true;menu.replaceChildren();return;}
  slashIndex=Math.min(slashIndex,slashFiltered.length-1);
  menu.replaceChildren();menu.hidden=false;
  slashFiltered.forEach((item,idx)=>{
    const btn=document.createElement('button');btn.type='button';btn.className='slash-item';
    btn.setAttribute('role','option');btn.setAttribute('aria-selected',String(idx===slashIndex));
    btn.append(node('span',item.cmd,'slash-cmd'),node('span',item.desc,'slash-desc'));
    btn.onclick=()=>{applySlashChoice(item);};
    menu.append(btn);
  });
}
function applySlashChoice(item){
  $('message').value=item.usage;renderSlashMenu();presentation.resizeComposer();
  try{saveDraft();}catch{}
  $('message').focus();
}
async function expandSlashCommand(raw){
  const m=/^\/(discuss|plan|review|compact)(?:\s+([\s\S]*))?$/i.exec(raw.trim());
  if(!m)return raw;
  const cmd=m[1].toLowerCase(),body=(m[2]??'').trim();
  if(cmd==='discuss'){
    if(!body)throw Error('請在 /discuss 後面輸入要多模型討論的問題。');
    if(current?.conversationsEnabled&&selectedConversation&&!current?.modes?.discussion){
      await api('conversations/modes',{conversationId:selectedConversation,discussion:true});
    }
    return '[多模型討論模式：請針對以下問題啟動匿名多模型討論並比較各席結論後再回答。]\n\n'+body;
  }
  if(cmd==='plan'){
    if(!body)throw Error('請在 /plan 後面輸入要規劃的任務。');
    return '[計畫模式：請先整理簡潔的執行步驟、預計修改的檔案與風險，並在關鍵決策點向我確認；在我回覆確認前不要修改工作區檔案。]\n\n'+body;
  }
  if(cmd==='review'){
    return '[跨廠商複審：請檢視目前工作區與近期產出，呼叫不同廠商的審查模型獨立審查並彙整發現。]'+(body?'\n\n補充重點：'+body:'');
  }
  return '[整理接續摘要：請把以上對話的目標、已做決定、已改動的檔案與尚未完成事項整理成一份精簡接續摘要，方便另開乾淨對話接續（原對話完整保留）。]'+(body?'\n\n補充重點：'+body:'');
}
$('message').addEventListener('input',()=>{renderSlashMenu();presentation.resizeComposer();try{saveDraft();}catch{error('草稿尚未保存到瀏覽器；重新整理前請先複製內容。');}});
let pastedImages=[],imageUploadsPending=0,reservedImageSlots=0;
function clearPastedImages(){
  for(const img of pastedImages)try{if(img.previewUrl)URL.revokeObjectURL(img.previewUrl);}catch{}
  pastedImages=[];renderPastedImages();
}
function renderPastedImages(){
  const box=$('pasted-images');if(!box)return;
  box.replaceChildren();box.hidden=!pastedImages.length;
  for(const [idx,img] of pastedImages.entries()){
    const item=node('span','','pasted-thumb');
    if(img.previewUrl){const thumb=document.createElement('img');thumb.src=img.previewUrl;thumb.alt=img.name;item.append(thumb);}
    item.append(node('span',img.name.slice(0,24)),button('×',()=>{
      try{if(img.previewUrl)URL.revokeObjectURL(img.previewUrl);}catch{}
      pastedImages.splice(idx,1);renderPastedImages();
    }));
    box.append(item);
  }
}
async function readFileAsBase64(file){
  const buf=await file.arrayBuffer(),bytes=new Uint8Array(buf);
  let bin='';const step=0x8000;
  for(let i=0;i<bytes.length;i+=step)bin+=String.fromCharCode(...bytes.subarray(i,i+step));
  return btoa(bin);
}
async function attachImageFiles(fileList){
  const files=[...fileList].filter(f=>/^image\/(png|jpeg|webp)$/i.test(f.type)||/\.(png|jpe?g|webp)$/i.test(f.name||''));
  if(!files.length)return;
  if(pastedImages.length+reservedImageSlots+files.length>4){error('每則訊息最多附加 4 張圖片。');return;}
  const epoch=sessionEpoch,conv=selectedConversation;
  imageUploadsPending++;reservedImageSlots+=files.length;
  try{
    for(const file of files){
      if(epoch!==sessionEpoch||conv!==selectedConversation)return;
      if(file.size>4*1024*1024){error('圖片大小不能超過 4 MB：'+file.name);continue;}
      try{
        const dataBase64=await readFileAsBase64(file);
        if(epoch!==sessionEpoch||conv!==selectedConversation)return;
        const saved=await api('images',{dataBase64,name:file.name||'screenshot.png'});
        if(epoch!==sessionEpoch||conv!==selectedConversation)return;
        if(pastedImages.some(img=>img.imageId===saved.imageId))continue;
        if(pastedImages.length>=4)continue;
        const previewUrl=typeof URL!=='undefined'&&typeof URL.createObjectURL==='function'?URL.createObjectURL(file):'';
        pastedImages.push({imageId:saved.imageId,mimeType:saved.mimeType,name:saved.name,previewUrl});
        renderPastedImages();
      }catch(e){if(epoch===sessionEpoch&&conv===selectedConversation)error('圖片上傳失敗：'+e.message);}
    }
  }finally{imageUploadsPending=Math.max(0,imageUploadsPending-1);reservedImageSlots=Math.max(0,reservedImageSlots-files.length);}
}
$('message').addEventListener('paste',event=>{
  const files=[...(event.clipboardData?.files??[])].filter(f=>/^image\/(png|jpeg|webp)$/i.test(f.type));
  if(!files.length)return;
  event.preventDefault();void attachImageFiles(files);
});

const memoryLabels={active:'使用中',candidate:'待確認',retracted:'已撤回',preference:'偏好',policy:'規範',fact:'事實',decision:'決定',hypothesis:'假設',
  'user-statement':'你說的','source-observation':'來源觀察','assistant-inference':'Mira 記的',reported:'已記錄陳述，未獨立查證','source-checked':'已確認引文來源',
  public:'公開',private:'私人',restricted:'受限'};
const label=value=>memoryLabels[value]??value;
function node(tag,text,className){const element=document.createElement(tag);element.textContent=text;if(className)element.className=className;return element;}
function rememberFocus(root){const active=document.activeElement;return root.contains?.(active)?active?.dataset?.focusKey:undefined;}
function restoreFocus(root,key,fallback){
  if(!key)return;const target=[...root.querySelectorAll('[data-focus-key]')].find(element=>element.dataset.focusKey===key);
  (target??fallback)?.focus({preventScroll:true});
}
function button(text,action){const element=node('button',text,'quiet');element.type='button';element.onclick=action;return element;}
function clearDetail(){detailRequest++;$('memory-detail').replaceChildren();$('memory-detail').hidden=true;$('memory-layout').classList.remove('has-detail');
  for(const row of $('memory-list').children)row.setAttribute('aria-pressed','false');}
function clearMemory(){memoryRequest++;clearDetail();memoryPage=undefined;lastMemorySearch=undefined;memoryOpen=false;
  $('memory-query').value='';$('memory-retracted').checked=false;$('memory-list').replaceChildren();$('memory-status').textContent='';
  $('memory-prev').hidden=true;$('memory-next').hidden=true;$('memory-export-note').hidden=true;selectTab(false);}
function selectTab(memory){clearTopics();clearSettings();memoryOpen=memory;$('memory-panel').hidden=!memory;$('chat-panel').hidden=memory;
  $('view-title').textContent=memory?'記憶與日記':current?.title??'工作對話';$('work-details').open=false;
  for(const [id,selected] of [['memory-tab',memory],['chat-tab',!memory]])$(id).setAttribute('aria-pressed',String(selected));
  if(!memory){memoryRequest++;clearDetail();}
  markPage();
}
// Side pages hide the conversation's subtitle, progress line and work controls; they belong to the chat.
function markPage(){$('stage').dataset.page=onSidePage()?'side':'chat';}
function syncTopicsClear(){const btn=$('topics-clear');if(btn)btn.hidden=!$('topics-query')?.value.trim();}
function clearTopics(){topicsOpen=false;topicsRequest++;topicDetailRequest++;topicsPage=undefined;topicsSearch=undefined;
  $('topics-panel').hidden=true;$('topics-tab').setAttribute('aria-pressed','false');$('topics-list').replaceChildren();
  $('topics-detail').replaceChildren();$('topics-detail').hidden=true;$('topics-status').textContent='';$('topics-query').value='';syncTopicsClear();
  $('topics-prev').hidden=true;$('topics-next').hidden=true;}
function selectTopics(){selectTab(false);topicsOpen=true;$('chat-panel').hidden=true;$('topics-panel').hidden=false;
  $('topics-tab').setAttribute('aria-pressed','true');$('chat-tab').setAttribute('aria-pressed','false');$('view-title').textContent='主題';markPage();}
async function browseTopics(){
  syncTopicsClear();
  const ticket=++topicsRequest,epoch=sessionEpoch;$('topics-detail').hidden=true;$('topics-prev').hidden=true;$('topics-next').hidden=true;
  $('topics-list').replaceChildren();$('topics-status').textContent='正在整理…';
  const owns=()=>ticket===topicsRequest&&epoch===sessionEpoch&&topicsOpen;
  try{
    const all=[];let before=null;
    for(let page=0;page<20;page++){
      const result=await api('conversations'+(before!==null?'?before='+before:''),undefined,false,owns);if(!owns())return;
      all.push(...result.items);before=result.nextBefore;if(before===null)break;
    }
    const query=$('topics-query').value.trim().toLowerCase(),other='還沒分類';
    const shown=all.filter(chat=>!chat.blank&&(!query||(chat.title+' '+(chat.topic??'')).toLowerCase().includes(query)));
    const groups=new Map();
    for(const chat of shown){const key=chat.topic??other;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(chat);}
    const order=[...groups.keys()].sort((a,b)=>Number(a===other)-Number(b===other)||groups.get(b).length-groups.get(a).length);
    const named=groups.size-(groups.has(other)?1:0);
    $('topics-status').textContent=!all.length?'還沒有對話。':!shown.length?'沒有符合的對話。':!named?
      '對話還沒分類。本機模型開著時，每段對話回覆後會自動分類。':named+' 個主題，'+shown.length+' 段對話';
    for(const key of order){
      const section=node('section','','topic-group');section.append(node('h3',key+'（'+groups.get(key).length+'）'));
      for(const chat of groups.get(key)){const card=button(chat.title,()=>void switchConversation(chat.id));card.className='memory-card';section.append(card);}
      $('topics-list').append(section);
    }
  }catch(e){if(owns())$('topics-status').textContent=e.message;}
}
$('topics-tab').onclick=()=>{selectTopics();void browseTopics();};
/** 設定: this browser's look and late-night note, plus what the host decides (read only). */
const THEME_KEY='mira-theme';
function readTheme(){try{const value=localStorage.getItem(THEME_KEY);return value==='light'||value==='dark'?value:'system';}catch{return 'system';}}
function applyTheme(value){const root=document.documentElement;if(!root)return;if(value==='system')delete root.dataset.theme;else root.dataset.theme=value;}
applyTheme(readTheme());
function clearSettings(){settingsOpen=false;$('settings-panel').hidden=true;$('settings-tab').setAttribute('aria-pressed','false');}
function selectSettings(){selectTab(false);settingsOpen=true;$('chat-panel').hidden=true;$('settings-panel').hidden=false;
  $('settings-tab').setAttribute('aria-pressed','true');$('chat-tab').setAttribute('aria-pressed','false');$('view-title').textContent='設定';markPage();
  const theme=readTheme();for(const value of ['system','light','dark'])$('theme-'+value).checked=value===theme;
  let nightOff=false;try{nightOff=localStorage.getItem('mira-night-off')==='1';}catch{}$('night-reminder').checked=!nightOff;
  renderSettingsReserve();}
$('settings-tab').onclick=selectSettings;
if($('reserve-range')){
  $('reserve-range').oninput=()=>{
    const next=Number($('reserve-range').value);
    if($('reserve-range-value'))$('reserve-range-value').textContent=next+'%';
    if($('reserve-setting'))$('reserve-setting').textContent=`用訂閱方案的雲端模型時，每個額度週期會留 ${next}% 給你自己用，Mira 不會用到這一段。放開滑桿即套用並寫入設定。`;
  };
  $('reserve-range').onchange=()=>{void saveReserve(Number($('reserve-range').value));};
}
for(const value of ['system','light','dark'])$('theme-'+value).onchange=()=>{try{if(value==='system')localStorage.removeItem(THEME_KEY);else localStorage.setItem(THEME_KEY,value);}catch{}applyTheme(value);};
$('night-reminder').onchange=()=>{try{if($('night-reminder').checked)localStorage.removeItem('mira-night-off');else localStorage.setItem('mira-night-off','1');}catch{}};
$('topics-search').onsubmit=event=>{event.preventDefault();void browseTopics();};
$('topics-query')?.addEventListener?.('input',syncTopicsClear);
$('topics-query')?.addEventListener?.('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing&&$('topics-query').value){event.preventDefault();$('topics-query').value='';syncTopicsClear();void browseTopics();}
});
if($('topics-clear'))$('topics-clear').onclick=()=>{$('topics-query').value='';syncTopicsClear();void browseTopics();$('topics-query').focus();};
async function browseMemory(offset=0,continuation=false){
  const ticket=++memoryRequest,epoch=sessionEpoch;clearDetail();memoryPage=undefined;
  $('memory-prev').hidden=true;$('memory-next').hidden=true;$('memory-export-note').hidden=true;$('memory-list').replaceChildren();$('memory-status').textContent='正在讀取記憶清單…';
  const params=new URLSearchParams({query:$('memory-query').value,retracted:$('memory-retracted').checked?'1':'0',offset:String(offset)});
  // Continuation pages must use exactly the same query and snapshot as the preceding page.
  if(continuation&&lastMemorySearch){params.set('query',lastMemorySearch.query);params.set('retracted',lastMemorySearch.retracted);params.set('view',lastMemorySearch.view);}
  try{
    const page=await api('memory?'+params);if(ticket!==memoryRequest||epoch!==sessionEpoch||!memoryOpen)return;
    memoryPage=page;lastMemorySearch={query:params.get('query'),retracted:params.get('retracted'),view:page.view};
    $('memory-status').textContent=!page.enabled?'這項工作還沒有開啟記憶功能。':!page.total?'沒有符合的記憶。':`共 ${page.total} 筆，這頁是第 ${page.offset+1}–${page.offset+page.items.length} 筆`;
    $('memory-export-note').hidden=!page.enabled;
    $('memory-export-link').setAttribute('href',page.enabled?apiUrl('memory/export'):'');
    for(const item of page.items){const card=button('',()=>void inspectMemory(item.id));card.className='memory-card';card.dataset.id=item.id;
      card.setAttribute('aria-label',item.title);card.setAttribute('aria-pressed','false');
      const badges=node('span','','badges');badges.append(node('span',label(item.status),'badge '+item.status),node('span',label(item.origin),'badge'));
      card.append(node('span',item.title,'memory-title'),...(saidConditions(item)?[]:[node('span',item.conditions,'memory-condition')]),badges);$('memory-list').append(card);
    }
    $('memory-prev').hidden=page.offset===0;$('memory-next').hidden=page.nextOffset===null;
  }catch(e){if(ticket===memoryRequest&&epoch===sessionEpoch&&memoryOpen)$('memory-status').textContent=e.message;}
}
let lastMemorySearch,lastSettled;
// A 你說的 entry's conditions are the placeholder 依你說的原話 (its statement is the owner's words); the 你說的 badge
// already says so, so the page leaves the placeholder out (owner 2026-11-30 browser check).
const saidConditions=record=>record.conditions==='依你說的原話';
function fields(record,parent){
  const badges=node('div','','badges');badges.append(node('span',label(record.status),'badge '+record.status),node('span',label(record.kind),'badge'),node('span','v'+record.version,'badge'));
  parent.append(node('h3',record.title),badges,node('p',record.statement,'memory-statement'));
  if(!saidConditions(record))parent.append(node('h4','適用條件'),node('p',record.conditions));
  const source=node('details','','memory-source');source.append(node('summary','來源與記錄資訊'));
  for(const [name,value] of [['記憶範圍',record.scope],['主題',record.topics.join('、')],
    ['來源類型',label(record.origin)],['查證狀態',label(record.verification)],['資料分級',label(record.dataClass)],
    ['記錄時間',new Date(record.capturedAt).toLocaleString()],['更新原因',record.reason],['來源位置',record.source.ref],['來源引文',record.source.quote]]){
    const part=node('div','','memory-field');part.append(node('h4',name),node('p',value));source.append(part);
  }
  parent.append(source);
}
async function inspectMemory(id,offset=0){
  clearDetail();const ticket=detailRequest,epoch=sessionEpoch,detail=$('memory-detail');detail.hidden=false;$('memory-layout').classList.add('has-detail');detail.append(node('p','正在讀取內容…'));
  for(const row of $('memory-list').children)row.setAttribute('aria-pressed',String(row.dataset.id===id));
  const valid=()=>ticket===detailRequest&&epoch===sessionEpoch&&memoryOpen;
  try{const packet=await api('memory/record?'+new URLSearchParams({id,offset:String(offset)}));if(!valid())return;
    detail.replaceChildren();detail.append(button('返回清單',()=>{clearDetail();for(const row of $('memory-list').children)if(row.dataset.id===id)row.focus();}));fields(packet.current,detail);
    const actions=node('div','','controls');
    if(packet.current.status!=='retracted')actions.append(button('修改',()=>editMemory(packet.current,actions)),button('刪除',()=>void removeMemory(packet.current)));
    const from=packet.sourceConversation;
    if(from)actions.append(button('看當時的對話'+(from.title?'：'+from.title:''),()=>void switchConversation(from.id)));
    const history=node('details','','memory-history');history.open=offset>0;history.append(node('summary',`版本紀錄（${packet.history.total}）`));const editSlot=node('div','','memory-edit-slot');actions.editSlot=editSlot;detail.append(actions,editSlot,history);
    const versions=node('div'),oldBody=node('section','','historical-record');oldBody.hidden=true;let versionTicket=0;
    for(const item of packet.history.items){const row=node('div','','memory-version');row.append(button(`v${item.version}（${label(item.status)}）`,async()=>{
      const read=++versionTicket;oldBody.hidden=false;oldBody.replaceChildren(node('p','正在讀取版本…'));
      try{const result=await api('memory/version?'+new URLSearchParams({id,version:String(item.version)}));if(!valid()||read!==versionTicket)return;
        oldBody.replaceChildren(node('h3',`歷史快照 v${item.version}（僅供查看）`));fields(result.record,oldBody);
      }catch(e){if(valid()&&read===versionTicket)oldBody.replaceChildren(node('p',e.message));}
    }),node('p',new Date(item.capturedAt).toLocaleString()+'，'+item.reason,'subtle'));versions.append(row);}
    history.append(versions);const pages=node('div','','controls');
    if(offset)pages.append(button('較新的版本',()=>void inspectMemory(id,Math.max(0,offset-20))));
    if(packet.history.nextOffset!==null)pages.append(button('較舊的版本',()=>void inspectMemory(id,packet.history.nextOffset)));
    history.append(pages,oldBody);detail.scrollIntoView?.({block:'start'});detail.focus();
  }catch(e){if(valid())detail.replaceChildren(button('返回清單',()=>{clearDetail();$('memory-query').focus();}),node('p',e.message));}
}
// The owner edits or deletes an entry directly; the change is recorded as the owner's own words and the old
// version stays in the version list.
function editMemory(record,actions){
  const form=node('form','','memory-edit'),title=node('input'),statement=node('textarea');
  title.value=record.title;title.maxLength=80;title.setAttribute('aria-label','標題');
  statement.value=record.statement;statement.maxLength=2700;statement.rows=4;statement.setAttribute('aria-label','內容');
  const save=node('button','儲存');save.type='submit';
  const buttons=node('div','','controls');buttons.append(save,button('取消',()=>{actions.editSlot.replaceChildren();actions.hidden=false;}));
  form.append(node('label','標題'),title,node('label','內容'),statement,buttons);
  form.onsubmit=async event=>{event.preventDefault();save.disabled=true;
    try{await api('memory/edit',{id:record.id,version:record.version,title:title.value,statement:statement.value});
      notice('改好了。Mira 之後會照新的內容。');await browseMemory();await inspectMemory(record.id);
    }catch(e){error(e.message);save.disabled=false;}};
  actions.hidden=true;actions.editSlot.replaceChildren(form);title.focus();
}
async function removeMemory(record){
  if(!confirm(`刪除「${record.title}」？\nMira 之後不會再用它。舊內容會留在版本紀錄裡，只有你看得到。`))return;
  try{await api('memory/delete',{id:record.id,version:record.version});notice('刪除了。');clearDetail();await browseMemory();}
  catch(e){error(e.message);}
}
$('chat-tab').onclick=()=>selectTab(false);
// Mira's diary and her own style changes (personal mode only): read-only diary, one-click undo for each change.
const CHANGE_KIND={add:'新增',replace:'換掉',remove:'拿掉',revert:'你還原了'};
const shortDate=t=>{const d=new Date(t);return `${d.getMonth()+1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;};
async function loadMiraSelf(){
  const epoch=sessionEpoch;let d;
  try{d=await api('diary');}catch{d=undefined;}
  if(epoch!==sessionEpoch)return;
  const ok=!!d?.enabled&&[d.entries,d.notes,d.changes].every(Array.isArray);
  $('mira-self').hidden=!ok;if(!ok)return;
  const item=(at,text,reason)=>{const el=node('div','','self-item'),time=node('time',shortDate(at));el.append(time,node('span',text));
    if(reason)el.append(node('span',reason,'self-reason'));return el;};
  $('diary-list').replaceChildren(...(d.entries.length?d.entries.map(e=>item(e.at,e.text)):[node('p','還沒有寫日記。','subtle')]));
  $('style-notes').replaceChildren(...(d.notes.length?d.notes.map(n=>item(n.since,n.text)):[node('p','目前沒有自己養成的小習慣。','subtle')]));
  $('style-changes').replaceChildren(...d.changes.map(c=>{
    const text=c.kind==='add'?`${CHANGE_KIND.add}「${c.after}」`:c.kind==='remove'?`${CHANGE_KIND.remove}「${c.before}」`:
      c.kind==='replace'?`把「${c.before}」${CHANGE_KIND.replace}成「${c.after}」`:`${CHANGE_KIND.revert}一次修改`;
    const el=item(c.at,text,c.kind==='revert'?'':'理由：'+c.reason);
    if(c.kind!=='revert'&&c.revertedBy===null){const undo=button('還原',async()=>{undo.disabled=true;
      let r;try{r=await api('style/revert',{changeId:c.id});}catch(e){el.append(node('span',e.message,'self-reason'));undo.disabled=false;return;}
      if(r.reverted){await loadMiraSelf();return;}
      el.append(node('span',r.reason==='changed-again-later-undo-that-first'?'後面還有修改，請先還原較新的那一筆。':'這筆已經還原過了。','self-reason'));});
      el.append(undo);}
    return el;}));
}
$('memory-tab').onclick=()=>{selectTab(true);void browseMemory();void loadMiraSelf();};
$('memory-search').onsubmit=event=>{event.preventDefault();void browseMemory();};
$('memory-prev').onclick=()=>void browseMemory(Math.max(0,memoryPage.offset-20),true);
$('memory-next').onclick=()=>void browseMemory(memoryPage.nextOffset,true);
$('message').addEventListener('keydown',event=>{
  if(slashFiltered.length){
    if(event.key==='ArrowDown'){event.preventDefault();slashIndex=(slashIndex+1)%slashFiltered.length;renderSlashMenu();return;}
    if(event.key==='ArrowUp'){event.preventDefault();slashIndex=(slashIndex-1+slashFiltered.length)%slashFiltered.length;renderSlashMenu();return;}
    if(event.key==='Escape'){event.preventDefault();slashFiltered=[];if($('slash-menu')){$('slash-menu').hidden=true;$('slash-menu').replaceChildren();}return;}
    if(event.key==='Tab'||(event.key==='Enter'&&!event.shiftKey&&slashFiltered[slashIndex].usage.endsWith(' '))){
      event.preventDefault();applySlashChoice(slashFiltered[slashIndex]);return;
    }
  }
  if(presentation.mobile())return;
  if(event.key!=='Enter'||event.shiftKey||event.altKey||event.isComposing||event.keyCode===229)return;
  event.preventDefault();if(!event.repeat)$('composer').requestSubmit();
});
$('login-form').addEventListener('submit',async event=>{event.preventDefault();try{csrf=(await api('login',{code:$('code').value.trim()})).csrf;await connected();}catch(e){error(e.message);}});
$('composer').addEventListener('submit',async event=>{
  event.preventDefault();if(busy||creatingConversation||!current)return;let message=$('message').value;if(!message.trim()){if(inputFiles.hasSelection())error('請說明要用附加檔案完成的工作，再送出訊息。');return;}
  if(!pending&&(inputFiles.blocked()||imageUploadsPending>0)){error('請先等檔案與圖片保存完成，再送出訊息。');return;}
  const submitEpoch=sessionEpoch,submitConv=selectedConversation;
  busy=true;$('send').disabled=true;error('');
  try{
    if(!pending&&message.trim().startsWith('/')){
      message=await expandSlashCommand(message);
      if(submitEpoch!==sessionEpoch||submitConv!==selectedConversation||!current)return;
      if(inputFiles.blocked()||imageUploadsPending>0){error('請先等檔案與圖片保存完成，再送出訊息。');return;}
      $('message').value=message;renderSlashMenu();
    }
    if(pending&&pending.message!==message){error('請先確認上一則訊息有沒有保存成功，或按「放棄重試」後再送出新的內容。');return;}
    if(!pending){let attachments;attachments=inputFiles.attachments();
      const images=pastedImages.map(({imageId,mimeType,name})=>({imageId,mimeType,name}));
      pending={clientRequestId:crypto.randomUUID(),message,revision:current.revision,...(rerunOf?{rerunOf}:{}),...(attachments.length?{attachments}:{}),...(images.length?{images}:{})};}
    try{localStorage.setItem(storageKey,JSON.stringify(pending));}catch{error('瀏覽器無法保存重試紀錄，請允許此網站使用本機儲存空間。');return;}
    draft();
    accept(await api('messages',pending));render();nightNote();$('chat-scroll').scrollTop=$('chat-scroll').scrollHeight;await refresh();if(current?.conversationsEnabled)await loadConversations();
  }catch(e){if(submitEpoch===sessionEpoch)error(e.message);}
  finally{busy=false;$('send').disabled=!!current?.trashed;draft();}
});
$('discard').onclick=()=>{if(confirm('放棄重試？已送出的工作不會取消。')){rerunOf=undefined;saveRerun();clearPastedImages();clearPending();$('message').value='';presentation.resizeComposer();try{saveDraft();error('');}catch{error('清除草稿尚未保存到瀏覽器。');}}};
$('cancel-rerun').onclick=()=>{if(pending||busy||!confirm('取消並清除這份重做草稿？已保存的原本工作不受影響。'))return;rerunOf=undefined;$('message').value='';saveRerun();saveDraft();draft();notice('已取消重做。',{autoHideMs:3500});};
for(const action of ['stop','resume','amend'])$(action).onclick=async()=>{
  if(action==='amend'&&!confirm('更正會停止目前的工作，之前的要求會保留。要繼續嗎？'))return;
  $(action).disabled=true;actionBusy++;error('');
  try{await api(action,action==='amend'?{revision:current.revision}:{});await refresh();
    notice(action==='amend'?(current.continuity?.excludedRevisions.length
      ?'目標已更正。部分舊內容因記憶或規範更新而暫不帶入；請補充這次的目標與必要限制。'
      :current.continuity?.redactedTurns?'目標已更正，舊記憶的原話暫不帶入，其餘內容會接續；有缺少的條件時 Mira 會再確認。'
      :'目標已更正，先前的要求會接續。請說明要更正的部分。'):action==='stop'?'工作已停止，排隊訊息保留。':current.routes?.length?'來源對話已允許排隊訊息繼續；目的對話的暫停狀態需在該對話處理。':'已允許尚未送出的排隊訊息繼續。');
  }catch(e){error(e.message);}finally{$(action).disabled=false;actionBusy--;}
};
$('logout').onclick=async()=>{actionBusy++;try{await api('logout',{});items.clear();render();$('message').value='';showLogin();}catch(e){error(e.message);}finally{actionBusy--;}};
// Presentation only: never reads credentials, sends requests, or changes work state.
function setupPresentation(){
  if(typeof window==='undefined'||typeof window.matchMedia!=='function')return presentation;
  const sidebar=$('sidebar'),toggle=$('navigation-toggle'),close=$('navigation-close'),backdrop=$('navigation-backdrop'),stage=$('stage');
  const narrow=window.matchMedia('(max-width:760px)');let open=false;
  function setNavigation(value,restore=false){
    open=narrow.matches&&value;
    $('workspace').dataset.navigation=open?'open':'closed';
    sidebar.inert=narrow.matches&&!open;stage.inert=open;backdrop.hidden=!open;
    toggle.setAttribute('aria-expanded',String(open));
    sidebar.setAttribute('role',narrow.matches?'dialog':'complementary');
    sidebar.setAttribute('aria-hidden',String(narrow.matches&&!open));
    if(open)sidebar.setAttribute('aria-modal','true');else sidebar.removeAttribute('aria-modal');
    if(open)close.focus();else if(restore&&narrow.matches)toggle.focus();
  }
  function closeNavigation(){const restore=open;setNavigation(false,restore);}
  toggle.onclick=()=>setNavigation(!open,true);close.onclick=closeNavigation;backdrop.onclick=closeNavigation;
  document.addEventListener('keydown',event=>{
    if(!open||event.defaultPrevented)return;
    if(event.key==='Escape'){event.preventDefault();closeNavigation();return;}
    if(event.key!=='Tab')return;
    const targets=[...sidebar.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),summary,[tabindex="0"]')]
      .filter(element=>element.getClientRects().length&&!element.closest('[hidden]'));
    const first=targets[0],last=targets.at(-1);if(!first)return;
    if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
    else if(!event.shiftKey&&(document.activeElement===last||!sidebar.contains(document.activeElement))){event.preventDefault();first.focus();}
  });
  function resizeComposer(){
    const message=$('message');if(!message.getClientRects().length)return;
    const scroller=$('chat-scroll'),follow=scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<80;
    const viewport=window.visualViewport?.height??window.innerHeight;
    const limit=Math.max(72,Math.min(184,Math.floor(viewport*.24)));
    message.style.height='auto';const height=Math.min(Math.max(48,message.scrollHeight),limit);
    message.style.height=height+'px';message.style.overflowY=message.scrollHeight>limit?'auto':'hidden';
    if(follow)scroller.scrollTop=scroller.scrollHeight;
  }
  function resizeViewport(){
    const viewport=window.visualViewport;
    if(viewport&&viewport.scale===1)document.documentElement.style.setProperty('--viewport-height',viewport.height+'px');
    else document.documentElement.style.removeProperty('--viewport-height');
    updateComposerPlaceholder();
    resizeComposer();
  }
  narrow.addEventListener('change',()=>{
    const sidebarFocused=sidebar.contains(document.activeElement),closeFocused=document.activeElement===close;
    setNavigation(false);
    if(narrow.matches&&sidebarFocused)toggle.focus();else if(closeFocused&&!narrow.matches)$('chat-tab').focus();
    resizeViewport();draft();
  });
  window.addEventListener('resize',resizeViewport);window.visualViewport?.addEventListener('resize',resizeViewport);
  $('message').addEventListener('focus',resizeComposer);
  for(const id of ['chat-tab','memory-tab','topics-tab','settings-tab']){
    const action=$(id).onclick;$(id).onclick=event=>{action(event);closeNavigation();resizeComposer();};
  }
  setNavigation(false);resizeViewport();return {openNavigation:()=>setNavigation(true),closeNavigation,resetNavigation:()=>setNavigation(false),isOpen:()=>open,resizeComposer,mobile:()=>narrow.matches};
}
presentation=setupPresentation();
setInterval(()=>{if(csrf&&!document.hidden)pollRefresh();},5000);
const launched=launchTicket!==undefined;
try{
  try{selectedConversation=localStorage.getItem('mira-conversation')??'';}catch{}
  if(launched){
    const ticket=launchTicket;launchTicket=undefined;
    try{csrf=(await api('local-login',{ticket},true)).csrf;}
    catch{csrf=(await api('session',undefined,true)).csrf;}
  }else csrf=(await api('session',undefined,true)).csrf;
  await connected();
}catch(failure){
  launchTicket=undefined;showLogin(failure.code??'connection-unavailable');
  if(launched&&!privateNetwork)error('請從 Mira 控制台重新開啟，也可以用配對碼連線。');
}
