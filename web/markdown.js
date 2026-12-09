// Marked supplies syntax tokens only. No generated HTML is inserted into the page.
export function createMarkdownRenderer(Lexer,options={}){
  return function renderMarkdown(container,source,doc=container.ownerDocument??document){
    const element=(tag,text)=>{const n=doc.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
    const literal=text=>element('span',text??'');
    function decode(text=''){
      if(!text.includes('&'))return text;
      const Parser=doc.defaultView?.DOMParser;
      if(!Parser)return text;
      // The parser only sees escaped text, never source markup. Decoded content is set with textContent.
      return new Parser().parseFromString('<!doctype html><body>'+text.replaceAll('<','&lt;').replaceAll('>','&gt;'),'text/html').body.textContent;
    }
    function safeLink(href){
      if(typeof href!=='string'||!/^https?:\/\//i.test(href)||/[\u0000-\u0020\u007f]/.test(href))return;
      try{const url=new URL(href);if(url.username||url.password)return;return url.href;}catch{return;}
    }
    function safeWorkspaceImagePath(href){
      if(typeof href!=='string'||/[\u0000-\u0020\u007f\\:?#]/.test(href))return;
      let decoded;
      try{decoded=decodeURIComponent(href);}catch{return;}
      const normalized=decoded.startsWith('./')?decoded.slice(2):decoded;
      const match=/^documents\/images\/([^/]+)$/.exec(normalized);
      if(!match)return;
      const name=match[1];
      if(!name||name.startsWith('.')||name.endsWith('.')||name.includes('..')||!/\.(?:png|jpe?g|webp|gif)$/i.test(name))return;
      return normalized;
    }
    function link(token,image=false){
      const rawHref=decode(token.href);
      if(image&&typeof options.resolveWorkspaceImage==='function'){
        const imagePath=safeWorkspaceImagePath(rawHref);
        const src=imagePath?options.resolveWorkspaceImage(imagePath):undefined;
        if(typeof src==='string'&&src.startsWith('/api/workspace-image?')){
          const node=element('a');node.className='markdown-image-link';
          node.setAttribute('href',src);node.setAttribute('target','_blank');node.setAttribute('rel','noopener noreferrer');
          const img=element('img');img.className='markdown-image';
          img.setAttribute('src',src);img.setAttribute('alt',decode(token.text||imagePath));img.setAttribute('loading','lazy');
          node.append(img);return node;
        }
      }
      const href=safeLink(rawHref);
      const node=element(href?'a':'span');
      if(href){node.setAttribute('href',href);node.setAttribute('target','_blank');node.setAttribute('rel','noopener noreferrer');node.setAttribute('title',href);}
      if(image)node.textContent='圖片：'+decode(token.text||token.href);
      else inline(node,token.tokens??[{type:'text',text:token.text??token.href}]);
      return node;
    }
    let count=0,depth=0;
    const bounded=fn=>{if(++depth>64)throw Error('markdown-depth');try{return fn();}finally{depth--;}};
    const visit=()=>{if(++count>20000)throw Error('markdown-size');};
    function inline(parent,tokens){bounded(()=>{for(const token of tokens){visit();let n;
      if(['strong','em','del'].includes(token.type)){n=element(token.type);inline(n,token.tokens);}
      else if(token.type==='codespan')n=element('code',token.text);
      else if(token.type==='br')n=element('br');
      else if(token.type==='link'||token.type==='image')n=link(token,token.type==='image');
      else if(token.type==='html')n=element('code',token.raw);
      else if(token.tokens){n=element('span');inline(n,token.tokens);}
      else n=literal(decode(token.text??token.raw));
      parent.append(n);
    }});}
    function blocks(parent,tokens){bounded(()=>{for(const token of tokens){visit();let n;
      switch(token.type){
        case 'space':case 'def':continue;
        case 'heading':n=element('h'+Math.min(6,token.depth+2));inline(n,token.tokens);break;
        case 'paragraph':case 'text':n=element('p');inline(n,token.tokens??[{type:'text',text:token.text}]);break;
        case 'hr':n=element('hr');break;
        case 'html':n=element('pre',token.raw);n.className='markdown-literal';break;
        case 'blockquote':n=element('blockquote');blocks(n,token.tokens);break;
        case 'code':{
          n=element('div');n.className='code-block';const bar=element('div');bar.className='code-toolbar';
          const language=(token.lang??'').split(/\s/)[0];bar.append(element('span',language||'程式碼'));
          const copy=element('button','複製程式碼');copy.type='button';copy.className='quiet';
          copy.onclick=async()=>{try{const clipboard=doc.defaultView?.navigator?.clipboard;if(!clipboard)throw Error('clipboard-unavailable');
            await clipboard.writeText(token.text);copy.textContent='已複製';}catch{copy.textContent='無法複製，請選取程式碼';}};
          bar.append(copy);const pre=element('pre');pre.tabIndex=0;pre.setAttribute('aria-label','程式碼');pre.append(element('code',token.text));n.append(bar,pre);break;
        }
        case 'list':{
          n=element(token.ordered?'ol':'ul');if(token.ordered)n.setAttribute('start',String(token.start));
          for(const item of token.items){const li=element('li');if(item.task){const check=element('input');check.type='checkbox';check.disabled=true;check.checked=item.checked;check.setAttribute('aria-label',item.checked?'已完成項目':'未完成項目');li.append(check);}blocks(li,item.tokens);n.append(li);}break;
        }
        case 'table':{
          n=element('div');n.className='markdown-table';n.tabIndex=0;n.setAttribute('role','region');n.setAttribute('aria-label','表格，可橫向捲動');
          const table=element('table'),thead=element('thead'),head=element('tr'),body=element('tbody');
          const cell=(tag,item,i)=>{const c=element(tag);if(tag==='th')c.setAttribute('scope','col');if(['left','center','right'].includes(token.align[i]))c.className='align-'+token.align[i];inline(c,item.tokens);return c;};
          token.header.forEach((item,i)=>head.append(cell('th',item,i)));thead.append(head);
          for(const row of token.rows){const tr=element('tr');row.forEach((item,i)=>tr.append(cell('td',item,i)));body.append(tr);}table.append(thead,body);n.append(table);break;
        }
        default:n=element('pre',token.raw??token.text??'');
      }
      parent.append(n);
    }});}
    const body=element('div');body.className='markdown-body';
    try{if(source.length>131072)throw Error('markdown-size');blocks(body,Lexer.lex(source,{gfm:true,breaks:false}));}
    catch{body.replaceChildren(element('pre',source));body.className+=' markdown-fallback';}
    // No 查看回覆原文 disclosure: it repeated the reply (owner 2026-12-02: 「都跟回答一模一樣了 留著感覺沒啥意義」).
    container.append(body);
  };
}
