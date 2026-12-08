/** Shared lexical defense; not a public classifier or semantic anonymizer. Scan before encoding. */
export function scanWorkerText(policy:{blockedTerms:string[]},text:string,maxBytes=24000):boolean{
 if(!Array.isArray(policy?.blockedTerms)||policy.blockedTerms.some(t=>typeof t!=='string'||!t.trim()))throw Error('invalid-worker-egress-policy');
 if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>maxBytes||text.includes('\0'))return false;
 const lower=text.toLowerCase();if(policy.blockedTerms.some(term=>lower.includes(term.toLowerCase())))return false;
 return ![
  /\b(?:sk-or-v1-|sk-ant-|sk-proj-)[a-z0-9_-]+/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:authorization\s*:\s*bearer|api[_ -]?key|password|access[_ -]?token|refresh[_ -]?token)\s*[:=]?\s*["']?[a-z0-9_+\/.=-]{12,}/i,
  /\b[A-Z]:[\\/]Users[\\/][^\s/\\]+/i,
  /\/(?:home|Users)\/[^\s/]+/,
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
 ].some(pattern=>pattern.test(text));
}
