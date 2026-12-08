import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {Lexer} from 'marked';
import {createMarkdownRenderer} from '../web/markdown.js';
import {createInputFiles,matchesAttachmentReceipt} from '../web/input-files.js';
// Existing contract doubles implement rendering but not native node moves. Keep
// this support in tests; real browsers already own these operations.
export function supportMessageNodeMoves(list,document){
  if(!list||typeof list.insertBefore==='function')return;
  const contains=(node,target)=>node===target||(node.children??[]).some(child=>contains(child,target));
  const error=name=>Object.assign(Error(name),{name});
  list.removeChild=node=>{
    const index=list.children.indexOf(node);if(index<0)throw error('NotFoundError');
    list.children.splice(index,1);node.parentNode=null;
    if(document.activeElement&&contains(node,document.activeElement)){document.activeElement.focused=false;document.activeElement=null;}
    return node;
  };
  list.insertBefore=(node,reference=null)=>{
    if(reference!==null&&!list.children.includes(reference))throw error('NotFoundError');
    if(contains(node,list))throw error('HierarchyRequestError');
    if(node===reference)return node;
    node.parentNode?.removeChild(node);
    const index=reference===null?list.children.length:list.children.indexOf(reference);
    list.children.splice(index,0,node);node.parentNode=list;return node;
  };
  list.append=(...nodes)=>{for(const node of nodes)list.insertBefore(node,null);};
  list.replaceChildren=(...nodes)=>{
    for(const child of [...list.children])list.removeChild(child);
    list.text='';for(const node of nodes)list.insertBefore(node,null);
  };
  for(const child of list.children)child.parentNode=list;
}
export function runBrowserApp(sandbox){
  supportMessageNodeMoves(sandbox.document.getElementById('messages'),sandbox.document);
  const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8')
    .replace("import {Lexer} from './marked.js';",'').replace("import {createMarkdownRenderer} from './markdown.js';",'')
    .replace("import {createInputFiles, matchesAttachmentReceipt} from './input-files.js';",'');
  return runInNewContext('(async()=>{'+source+'})()',{setTimeout,clearTimeout,...sandbox,Lexer,createMarkdownRenderer,createInputFiles,matchesAttachmentReceipt});
}
