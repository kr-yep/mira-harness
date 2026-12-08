import {readFileSync,readdirSync,lstatSync} from 'node:fs';
import {join,extname} from 'node:path';

// Runtime verification of user document output in its disposable candidate copy.
// Mira's own regression/typecheck runner lives only in qualification/cli.
const [mode]=process.argv.slice(2);
if(mode!=='documents')throw Error(mode==='code'?'mira-self-check-moved-to-qualification':'unknown-check-mode');
const root=process.cwd();
let count=0;
const decoder=new TextDecoder('utf-8',{fatal:true});
function visit(directory){
  for(const entry of readdirSync(directory,{withFileTypes:true})){
    if(entry.name.startsWith('.')||entry.name==='node_modules')continue;
    const path=join(directory,entry.name),stat=lstatSync(path);
    if(stat.isSymbolicLink())throw Error('document-link-not-allowed');
    if(stat.isDirectory()){visit(path);continue;}
    if(!stat.isFile()||stat.size>1024*1024)throw Error('invalid-document-file');
    if(!['.md','.txt','.json','.csv'].includes(extname(path)))throw Error('unsupported-document-format');
    const text=decoder.decode(readFileSync(path));if(text.includes('\0'))throw Error('binary-document');
    if(extname(path)==='.json')JSON.parse(text);count++;
  }
}
visit(root);if(!count)throw Error('no-documents');
console.log(`Checked ${count} UTF-8 text files and JSON syntax. Factual accuracy and task completion require Main review.`);
