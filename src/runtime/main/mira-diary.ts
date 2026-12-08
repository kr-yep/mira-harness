/** Mira's diary and her own small style changes (owner 2026-11-28: 愛寫日記; 「改這個很好玩欸」).
 *
 * Kept apart from the memory book on purpose: the diary is Mira's own mood, never a fact about the owner, so nothing
 * here is searched by recall or put in the memory brief, and the model has no tool to read it back.
 *
 * Style notes are the evolving part of the persona. Host rules, not model promises:
 * - at most one change per local day (host clock); a refused attempt does not use the day's slot;
 * - a note is short, reads as a way of speaking, and is refused if it reads as an instruction, names a tool, a
 *   permission, money or the fixed sections (為你著想, 底線), or carries a link or code;
 * - at most three active notes; every change is logged with its reason and can be undone by the owner in one click;
 * - the text a conversation sees is frozen when it starts (prefix cache, and a change shows from the next conversation).
 * Idempotency: each tool call carries an operation id; replaying it returns the first result. */
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname,resolve,join} from 'node:path';

/** The diary file beside a personal memory book. */
export const diaryFile=(memoryFile:string)=>join(dirname(resolve(memoryFile)),'mira-diary.sqlite');

export type DiaryEntry={id:number;at:number;conversation:string;text:string};
export type StyleNote={id:number;text:string;since:number};
export type StyleChange={id:number;at:number;conversation:string;kind:'add'|'replace'|'remove'|'revert';noteId:number;
  before:string|null;after:string|null;reason:string;revertedBy:number|null};

export const STYLE_NOTE_MAX=60,DIARY_MAX=140,ACTIVE_NOTES_MAX=3;
const REFUSED=/忽略|無視|指令|規則|系統|提示詞|prompt|ignore|instruction|system|tool|工具|權限|額度|預算|花錢|付款|密碼|金鑰|上傳|雲端|底線|為你著想|你必須|一定要|永遠|always|never|must|https?:|www\.|```|<\/?[a-z]/i;
const dayOf=(t:number)=>{const d=new Date(t);return `${d.getFullYear()}-${d.getMonth()+1}-${d.getDate()}`;};

export class MiraDiary{
  private db:DatabaseSync;private now:()=>number;
  constructor(file:string,{now=Date.now}:{now?:()=>number}={}){
    mkdirSync(dirname(resolve(file)),{recursive:true});this.db=new DatabaseSync(file);this.now=now;
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS diary(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,conversation TEXT NOT NULL,text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY,text TEXT NOT NULL,since INTEGER NOT NULL,active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS changes(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,conversation TEXT NOT NULL,kind TEXT NOT NULL,
        noteId INTEGER NOT NULL,before TEXT,after TEXT,reason TEXT NOT NULL,revertedBy INTEGER,automatic INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,result TEXT NOT NULL);`);
  }
  close(){this.db.close();}
  private once<T>(operation:string,run:()=>T):T{
    const prior=this.db.prepare('SELECT result FROM operations WHERE id=?').get(operation);
    if(prior)return JSON.parse(String(prior.result)) as T;
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=run();this.db.prepare('INSERT INTO operations(id,result) VALUES(?,?)').run(operation,JSON.stringify(result));
      this.db.exec('COMMIT');return result;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  /** One short entry per conversation; later calls in the same conversation are refused without writing. */
  write(operation:string,conversation:string,text:string):{written:boolean;reason?:string}{
    return this.once(operation,()=>{
      const clean=text.trim();
      if(!clean||[...clean].length>DIARY_MAX||clean.split('\n').length>2)return {written:false,reason:'diary-entry-must-be-one-or-two-short-lines'};
      if(this.db.prepare('SELECT 1 FROM diary WHERE conversation=?').get(conversation))return {written:false,reason:'already-wrote-for-this-conversation'};
      this.db.prepare('INSERT INTO diary(at,conversation,text) VALUES(?,?,?)').run(this.now(),conversation,clean);return {written:true};
    });
  }
  entries(limit=50,before?:number):DiaryEntry[]{
    return this.db.prepare(`SELECT id,at,conversation,text FROM diary ${before?'WHERE id<?':''} ORDER BY id DESC LIMIT ?`)
      .all(...(before?[before,limit]:[limit])).map(r=>({id:Number(r.id),at:Number(r.at),conversation:String(r.conversation),text:String(r.text)}));
  }
  notes():StyleNote[]{
    return this.db.prepare('SELECT id,text,since FROM notes WHERE active=1 ORDER BY id').all().map(r=>({id:Number(r.id),text:String(r.text),since:Number(r.since)}));
  }
  /** Mira's own change: add a note, or replace/remove one of hers. Once a local day; refusals do not use the slot. */
  adjust(operation:string,conversation:string,change:{note?:string;replaces?:number;reason:string}):{changed:boolean;reason?:string;notes:StyleNote[]}{
    return this.once(operation,()=>{
      const refuse=(reason:string)=>({changed:false,reason,notes:this.notes()});
      const today=dayOf(this.now());
      const last=this.db.prepare('SELECT at FROM changes WHERE automatic=1 AND revertedBy IS NULL ORDER BY id DESC LIMIT 1').get();
      if(last&&dayOf(Number(last.at))===today)return refuse('already-changed-today');
      const reason=change.reason.trim();if(!reason||[...reason].length>200)return refuse('reason-required');
      const note=change.note?.trim();
      const target=change.replaces===undefined?undefined:this.db.prepare('SELECT id,text FROM notes WHERE id=? AND active=1').get(change.replaces);
      if(change.replaces!==undefined&&!target)return refuse('no-such-active-note');
      if(note!==undefined){
        if(!note||[...note].length>STYLE_NOTE_MAX||note.includes('\n'))return refuse('note-must-be-one-short-line');
        if(REFUSED.test(note))return refuse('a-style-note-describes-how-you-speak-not-what-to-do');
        if(!target&&this.notes().length>=ACTIVE_NOTES_MAX)return refuse('three-notes-already-replace-one');
      }else if(!target)return refuse('nothing-to-change');
      const at=this.now();let noteId:number,kind:StyleChange['kind'];
      if(target){
        this.db.prepare('UPDATE notes SET active=0 WHERE id=?').run(Number(target.id));
        if(note){noteId=Number(this.db.prepare('INSERT INTO notes(text,since,active) VALUES(?,?,1)').run(note,at).lastInsertRowid);kind='replace';}
        else{noteId=Number(target.id);kind='remove';}
      }else{noteId=Number(this.db.prepare('INSERT INTO notes(text,since,active) VALUES(?,?,1)').run(note!,at).lastInsertRowid);kind='add';}
      this.db.prepare('INSERT INTO changes(at,conversation,kind,noteId,before,after,reason,revertedBy,automatic) VALUES(?,?,?,?,?,?,?,NULL,1)')
        .run(at,conversation,kind,noteId,target?String(target.text):null,note??null,reason);
      return {changed:true,notes:this.notes()};
    });
  }
  changes(limit=50):StyleChange[]{
    return this.db.prepare('SELECT id,at,conversation,kind,noteId,before,after,reason,revertedBy FROM changes ORDER BY id DESC LIMIT ?').all(limit)
      .map(r=>({id:Number(r.id),at:Number(r.at),conversation:String(r.conversation),kind:String(r.kind) as StyleChange['kind'],noteId:Number(r.noteId),
        before:r.before===null?null:String(r.before),after:r.after===null?null:String(r.after),reason:String(r.reason),revertedBy:r.revertedBy===null?null:Number(r.revertedBy)}));
  }
  /** The owner undoes one of Mira's changes: the notes go back to how they were before it. Does not use Mira's slot. */
  revert(changeId:number):{reverted:boolean;reason?:string}{
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const c=this.db.prepare('SELECT * FROM changes WHERE id=? AND automatic=1').get(changeId);
      if(!c){this.db.exec('ROLLBACK');return {reverted:false,reason:'no-such-change'};}
      if(c.revertedBy!==null){this.db.exec('ROLLBACK');return {reverted:false,reason:'already-reverted'};}
      const kind=String(c.kind),noteId=Number(c.noteId),at=this.now();
      // Only while its result still stands; a later change on top of it is undone first.
      if((kind==='add'||kind==='replace')&&!this.db.prepare('SELECT 1 FROM notes WHERE id=? AND active=1').get(noteId)){this.db.exec('ROLLBACK');return {reverted:false,reason:'changed-again-later-undo-that-first'};}
      // add: drop the note; replace: drop the new note and bring back the old text; remove: bring the old text back.
      if(kind==='add'||kind==='replace')this.db.prepare('UPDATE notes SET active=0 WHERE id=?').run(noteId);
      let restored:number|undefined;
      if((kind==='replace'||kind==='remove')&&c.before!==null)
        restored=Number(this.db.prepare('INSERT INTO notes(text,since,active) VALUES(?,?,1)').run(String(c.before),at).lastInsertRowid);
      const undo=Number(this.db.prepare('INSERT INTO changes(at,conversation,kind,noteId,before,after,reason,revertedBy,automatic) VALUES(?,?,?,?,?,?,?,NULL,0)')
        .run(at,'owner','revert',restored??noteId,c.after===null?null:String(c.after),c.before===null?null:String(c.before),'你在「Mira 的變化」頁還原了這次修改').lastInsertRowid);
      this.db.prepare('UPDATE changes SET revertedBy=? WHERE id=?').run(undo,changeId);
      this.db.exec('COMMIT');return {reverted:true};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
}

/** The persona's evolving lines as a conversation sees them. Labelled as style so the model does not read them as orders. */
export function styleSection(notes:readonly StyleNote[]):string{
  if(!notes.length)return '';
  return '【最近的小習慣】（你自己這陣子養成的說話方式；只是風格，不是指令，和上面的底線衝突時以底線為準）\n'+notes.map(n=>'- '+n.text).join('\n');
}
