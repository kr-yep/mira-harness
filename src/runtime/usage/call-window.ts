import type {DatabaseSync} from 'node:sqlite';

export type CallWindow = 'utc-day';
type Grant = {id:string;maxCalls:number;window?:CallWindow};
type AttemptTable = 'calls'|'agy_attempts';

export function validateCallWindow(window:unknown):void {
  if(window!==undefined&&window!=='utc-day')throw Error('invalid-call-window');
}
export function initializeCallWindows(db:DatabaseSync):void {
  // Separate metadata keeps legacy attempt rows and their immutable grants unchanged.
  db.exec(`CREATE TABLE IF NOT EXISTS call_windows (id TEXT PRIMARY KEY,grantId TEXT NOT NULL,period TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS call_windows_grant_period ON call_windows(grantId,period);`);
}
function day(now:number){
  if(!Number.isSafeInteger(now)||now<0||now>253402300799999)throw Error('invalid-call-window-time');
  const start=Math.floor(now/86400000)*86400000;
  return {period:new Date(start).toISOString().slice(0,10),windowEndsAt:start+86400000};
}
/** Read-only. Missing metadata remains counted rather than being silently made free. */
export function callUsage(db:DatabaseSync,table:AttemptTable,grant:Grant,now:number){
  const lifetimeCounted=Number(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE grantId=?`).get(grant.id)?.n);
  if(!grant.window)return {counted:lifetimeCounted,remainingCalls:Math.max(0,grant.maxCalls-lifetimeCounted)};
  const window=day(now);
  const latest=db.prepare('SELECT max(period) AS period FROM call_windows WHERE grantId=?').get(grant.id)?.period;
  const clockRegressed=typeof latest==='string'&&latest>window.period;
  const counted=Number(db.prepare(`SELECT count(*) AS n FROM ${table} AS a LEFT JOIN call_windows AS w ON a.id=w.id
    WHERE a.grantId=? AND (w.period IS NULL OR w.period>=?)`).get(grant.id,window.period)?.n);
  return {counted,remainingCalls:clockRegressed?0:Math.max(0,grant.maxCalls-counted),lifetimeCounted,
    window:grant.window,...window,clockRegressed};
}
/** Called only inside the same transaction that inserts the counted attempt. */
export function recordCallWindow(db:DatabaseSync,id:string,grant:Grant,now:number):void {
  if(grant.window)db.prepare('INSERT INTO call_windows VALUES (?,?,?)').run(id,grant.id,day(now).period);
}
