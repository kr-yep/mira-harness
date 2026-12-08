import defaultExport, {isAbsoluteUrl, type Options} from '/app/index.js';
const options: Options = {httpOnly:false};
const first: boolean = defaultExport('ftp://example.com',options);
const second: boolean = isAbsoluteUrl('ftp://example.com',options);
// @ts-expect-error URL inputs remain strings.
isAbsoluteUrl(123);
// @ts-expect-error Option values remain booleans.
isAbsoluteUrl('https://example.com',{httpOnly:'yes'});
// @ts-expect-error The existing default export also rejects non-strings.
defaultExport(123);
void [first,second];
