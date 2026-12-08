/** File bodies live only in memory and on the authenticated host. */
function base64(bytes){
 const chunks=[];
 // Full chunks are a multiple of three so only the final chunk can add padding.
 for(let offset=0;offset<bytes.length;offset+=24576)chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset,offset+24576))));
 return chunks.join('');
}
export function matchesAttachmentReceipt(pending,item){
 const selected=pending.attachments??[],manifest=item.attachmentManifest;
 if(!selected.length)return !manifest?.items?.length;
 return /^[a-f0-9]{64}$/.test(manifest?.hash??'')&&manifest.items?.length===selected.length&&
  selected.every((file,index)=>file.uploadId===manifest.items[index].uploadId&&file.sha256===manifest.items[index].sha256);
}
export function createInputFiles({document,api,context,storage,uuid,onError,onChange,onImageFiles}){
 const $=id=>document.getElementById(id),rows=new Map();let key='',selected=[],uploads=[],operations={},epoch=0,request=0,listRequest=0,locked=false,mutating=false,policy={};
 const IMAGE_EXTS=['.png','.jpg','.jpeg','.webp'];
 const isImageFile=file=>/^image\/(png|jpeg|webp)$/i.test(file?.type||'')||IMAGE_EXTS.includes('.'+String(file?.name||'').split('.').pop().toLowerCase());
 const node=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
 const control=(text,fn,disabled=false)=>{const n=node('button',text);n.type='button';n.disabled=disabled;n.onclick=fn;return n;};
 const token=()=>JSON.stringify([epoch,context()]);
 const save=()=>{try{if(key)storage.setItem(key,JSON.stringify({selected,uploads:uploads.map(({clientUploadId,name,size})=>({clientUploadId,name,size})),operations}));return true;}catch{onError('瀏覽器無法保存檔案重試識別；請允許此網站使用本機儲存空間。');return false;}};
 const clearPreview=()=>{request++;$('input-file-preview').replaceChildren();$('input-file-preview').hidden=true;};
 const blocked=()=>locked||mutating||uploads.length>0;
 const selectable=file=>file&&['draft','accepted'].includes(file.status)&&!file.withdrawalPending&&!operations[file.uploadId];
 const filePolicy=name=>name.toLowerCase().endsWith('.pdf')?policy.documents:policy;
 const extensions=()=>[...(policy.allowedExtensions??[]),...(policy.documents?.allowedExtensions??[]),...(onImageFiles?IMAGE_EXTS:[])];
 const rejectedUpload=new Set(['invalid-json','invalid-file-draft-query','invalid-file-id','invalid-input-file-envelope','invalid-input-file-base64','invalid-input-file-name','invalid-input-file-media-type','unsupported-input-file-format','input-file-not-utf8-text','input-file-not-pdf-header','input-files-not-enabled','input-file-too-large','input-too-large']);
 function render(){
  $('input-file-picker').disabled=(!policy.enabled&&!onImageFiles)||locked||mutating;
  $('input-file-picker').accept=extensions().join(',');
  const size=bytes=>bytes>=1024*1024?`${Math.round(bytes/1024/1024*10)/10} MB`:`${Math.round(bytes/1024)} KB`;
  if($('input-file-label'))$('input-file-label').textContent=onImageFiles?(policy.documents?'選擇檔案（PDF、文字檔或圖片）':'選擇文字檔或圖片'):(policy.documents?'選擇 PDF 或文字檔':'選擇文字檔');
  const imgHint=onImageFiles?'圖片 .png、.jpg、.webp（每張 4 MB 內，亦可直接 Ctrl+V 貼上）。':'';
  $('input-file-policy').textContent=policy.enabled?`${policy.documents?`PDF（每檔 ${size(policy.documents.maxBytes)} 內）、`:''}文字檔 ${(policy.allowedExtensions??[]).join('、')}（每檔 ${size(policy.maxBytes)} 內）${imgHint?'、'+imgHint:'。'}選檔後先保存，按「送出」才交給 Mira。${policy.documents?'PDF 由本機 Docling 解析。':'這段對話僅接受文字檔與圖片；可另開支援 PDF 的對話。'}`:(imgHint||'目前還不能加入檔案。');
  const list=$('input-file-list');list.replaceChildren();
  for(const upload of uploads){const row=node('div',`${upload.name}（${upload.size} bytes）${upload.file?'上傳結果尚待確認':'請重新選取原檔'}`);row.className='input-file';
   if(upload.file)row.append(control('重試上傳',()=>uploadOne(upload),locked||mutating));row.append(control('檢查保存結果',()=>reload().catch(e=>onError(e.message)),locked||mutating));list.append(row);}
  for(const file of rows.values()){
   if(!['draft','accepted'].includes(file.status)&&!file.withdrawalPending)continue;
   const row=node('div','');row.className='input-file';row.append(node('p',`${file.name}（${file.byteLength} bytes）${file.status==='draft'?'未送出草稿':'已受理來源'}`));
   const identity=node('details','');identity.append(node('summary','來源識別'),node('p',`SHA-256：${file.sha256}；來源識別：${file.uploadId}`));row.append(identity);
   if(['draft','accepted'].includes(file.status))row.append(control(selected.includes(file.uploadId)?'取消附加':'附加到下一則訊息',()=>{selected=selected.includes(file.uploadId)?selected.filter(id=>id!==file.uploadId):[...selected,file.uploadId];save();render();},blocked()||!selectable(file)));
   row.append(control('預覽',()=>preview(file),!!file.withdrawalPending));
   if(file.status==='draft')row.append(control('移除草稿',()=>mutation('discard',file),blocked()));
   else {row.append(node('p',`撤回「${file.name}」會影響用到這個檔案的工作；Mira 會停止受影響的執行並更正。原本的要求與紀錄都會保留。`));row.append(control(file.withdrawalPending||operations[file.uploadId]?'重試撤回來源':'撤回此來源',()=>mutation('withdraw',file),blocked()));}
   list.append(row);
  }
  onChange?.();
 }
 function update(packet){listRequest++;policy=packet?.policy??{};const old=JSON.stringify([...rows.values()]);rows.clear();for(const file of packet?.items??[])rows.set(file.uploadId,file);
  uploads=uploads.filter(upload=>{const receipt=[...rows.values()].find(file=>file.clientUploadId===upload.clientUploadId);if(receipt){if(receipt.status==='draft'&&!selected.includes(receipt.uploadId))selected.push(receipt.uploadId);return false;}return true;});
  selected=selected.filter(id=>selectable(rows.get(id)));for(const id of Object.keys(operations))if(rows.get(id)?.status==='withdrawn')delete operations[id];
  if(old!==JSON.stringify([...rows.values()]))clearPreview();save();render();
 }
 async function reload(){const owner=token(),id=++listRequest;const packet=await api('files');if(owner===token()&&id===listRequest)update(packet);}
 async function uploadOne(upload){if(locked||mutating||!upload.file)return;const owner=token();mutating=true;render();let sent=false;
  try{const bytes=new Uint8Array(await upload.file.arrayBuffer()),format=filePolicy(upload.name);
   if(!format||bytes.length>format.maxBytes)throw Error('檔案超過此格式允許的大小。');
   if(!upload.name.toLowerCase().endsWith('.pdf')){const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(text.includes('\0'))throw Error('文字檔含有 NUL 字元，請另存為純文字後再選取。');}
   const data={clientUploadId:upload.clientUploadId,file:{name:upload.name,dataBase64:base64(bytes),mediaType:upload.file.type||undefined}};
   if(policy.maxBodyBytes&&new TextEncoder().encode(JSON.stringify(data)).length>policy.maxBodyBytes)throw Error('檔案太大，超過允許的大小。');
   if(owner!==token())return;sent=true;await api('files',data);if(owner===token())await reload();
  }catch(e){if(owner===token()){const rejected=!sent||rejectedUpload.has(e.code);if(rejected){uploads=uploads.filter(item=>item!==upload);save();}onError((!rejected?'檔案未確認保存；文字沒有送出。':'檔案格式或內容不符合要求，未保存。')+e.message);}}finally{if(owner===token()){mutating=false;render();}}
 }
 async function choose(){if(locked||mutating)return;const owner=token(),files=Array.from($('input-file-picker').files??[]);$('input-file-picker').value='';
  const imgFiles=onImageFiles?files.filter(isImageFile):[],docFiles=onImageFiles?files.filter(f=>!isImageFile(f)):files;
  if(imgFiles.length){mutating=true;render();try{await onImageFiles(imgFiles);}finally{if(owner===token()){mutating=false;render();}}}
  for(const file of docFiles){if(owner!==token())return;const ext='.'+file.name.split('.').pop().toLowerCase(),format=filePolicy(file.name);if(!policy.enabled||!extensions().includes(ext)||!format||file.size>format.maxBytes){onError('請選取此對話允許的檔案格式與大小。');continue;}
   let upload=uploads.find(item=>!item.file&&item.name===file.name&&item.size===file.size);
   if(!upload){upload={clientUploadId:uuid(),name:file.name,size:file.size};uploads.push(upload);}upload.file=file;if(!save()){uploads=uploads.filter(item=>item!==upload);render();return;}await uploadOne(upload);}
  render();
 }
 async function preview(file,offset=0){const owner=token(),id=++request;const region=$('input-file-preview');region.hidden=false;region.replaceChildren(node('p','正在讀取來源…'));
  try{const packet=await api('files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:String(file.revision),offset:String(offset)}));
   const live=rows.get(file.uploadId);if(owner!==token()||id!==request||live?.sha256!==file.sha256||live?.revision!==file.revision||live?.status!==file.status)return;
   if(packet.sha256!==file.sha256||packet.revision!==file.revision||packet.uploadId!==file.uploadId)throw Error('檔案內容剛有變動，請重新查看。');
   if(packet.format==='.pdf'){
    region.replaceChildren(node('p',`${file.name}（${file.byteLength} bytes）。送出後 Mira 會讀取需要的頁面。`),control('關閉預覽',clearPreview));return;
   }
   region.replaceChildren(node('p',`${file.name}，字元 ${packet.offset}–${packet.offset+packet.text.length} / ${packet.totalChars}`),node('pre',packet.text),control('關閉預覽',clearPreview));
   if(packet.nextOffset!=null)region.append(control('下一段',()=>preview(file,packet.nextOffset)));
  }catch(e){if(owner===token()&&id===request)region.replaceChildren(node('p',e.message),control('關閉預覽',clearPreview));}
 }
 async function mutation(kind,file){if(blocked())return;const owner=token();mutating=true;clearPreview();
  const data={uploadId:file.uploadId,revision:file.revision};if(kind==='withdraw'){operations[file.uploadId]??={operationId:file.withdrawalPending?.operationId??uuid(),revision:file.withdrawalPending?.expectedFileRevision??file.revision};data.operationId=operations[file.uploadId].operationId;data.revision=operations[file.uploadId].revision;if(!save()){mutating=false;render();return;}}render();
  try{await api('files/'+kind,data);if(owner===token()){if(kind==='discard')selected=selected.filter(id=>id!==file.uploadId);await reload();}}
  catch(e){if(owner===token())onError((kind==='withdraw'?'撤回結果尚待確認，請用相同操作重試。':'草稿移除尚待確認。')+e.message);}
  finally{if(owner===token()){mutating=false;render();}}
 }
 $('input-file-picker').addEventListener('change',()=>void choose());
 return {bind(state){epoch++;clearPreview();rows.clear();mutating=false;key='mira-files:'+state.workId+':'+(state.conversationId??'');
   let saved;try{saved=JSON.parse(storage.getItem(key)??'null');}catch{}selected=saved?.selected??[];uploads=saved?.uploads??[];operations=saved?.operations??{};update(state.inputFiles);},update,
  clear(){epoch++;key='';rows.clear();selected=[];uploads=[];operations={};mutating=false;policy={};clearPreview();render();},clearPreview,
  lock(value){locked=value;render();},blocked,
  attachments(){if(blocked()&&!locked)throw Error('請先確認檔案保存，再送出訊息。');return selected.map(id=>{const file=rows.get(id);if(!selectable(file))throw Error('附加的檔案有變動，請重新確認清單。');return {uploadId:file.uploadId,sha256:file.sha256};});},
  accepted(attachments){const ids=new Set((attachments??[]).map(file=>file.uploadId));selected=selected.filter(id=>!ids.has(id));save();render();},hasSelection:()=>selected.length>0};
}
