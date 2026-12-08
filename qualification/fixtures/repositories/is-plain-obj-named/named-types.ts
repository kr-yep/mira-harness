import defaultExport, {isPlainObject} from '/app/index.js';
declare const value: unknown;
if (isPlainObject<number>(value)) { const n: number = value['x']; void n; }
if (defaultExport<string>(value)) { const s: string = value['x']; void s; }
const sameType: typeof defaultExport = isPlainObject;
void sameType;
