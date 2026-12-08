// Static dependency qualification, not a production startup scan.
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {dirname,join,relative,resolve,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

export function productionBoundary(root){
  const files=[];
  const visit=dir=>{if(!existsSync(join(root,dir)))return;
    for(const entry of readdirSync(join(root,dir),{withFileTypes:true})){
      const name=dir+'/'+entry.name;if(entry.isDirectory())visit(name);
      else if(/\.(?:[cm]?js|tsx?)$/.test(name))files.push(name);
    }};
  for(const dir of ['src','scripts','extensions','web'])visit(dir);
  const violations=[],dynamic=[];
  for(const file of files){
    const source=ts.createSourceFile(file,readFileSync(join(root,file),'utf8'),ts.ScriptTarget.Latest,true);
    const position=node=>source.getLineAndCharacterOfPosition(node.getStart(source)).line+1;
    const forbidden=specifier=>/^(?:test|qualification|examples|experiments)\//.test(specifier)||
      /^(?:node:)?(?:test|assert)(?:\/|$)/.test(specifier);
    const targetOf=(specifier,base)=>{
      if(specifier.startsWith('file:')){try{specifier=fileURLToPath(specifier);}catch{return specifier;}}
      return (specifier.startsWith('.')||isAbsolute(specifier)?relative(root,resolve(base,specifier)):specifier).replaceAll('\\','/');
    };
    const inspect=(value,node)=>{
      const line=position(node);
      if(!ts.isStringLiteralLike(value)){dynamic.push({file,line,expression:value.getText(source)});return;}
      const specifier=value.text;
      const target=targetOf(specifier,resolve(root,dirname(file)));
      if(forbidden(target))
        violations.push({file,line,specifier,target});
    };
    // Imports alone miss a runtime script launching the verification suite.
    // Follow direct child_process calls and immutable argument aliases; computed
    // host-configured commands remain a separate source-review responsibility.
    const children=new Set(),namespaces=new Set(),bindings=new Map();
    const subprocessNames=new Set(['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']);
    const collect=node=>{
      if(ts.isImportDeclaration(node)&&ts.isStringLiteralLike(node.moduleSpecifier)&&
        ['child_process','node:child_process'].includes(node.moduleSpecifier.text)){
        const b=node.importClause?.namedBindings;
        if(b&&ts.isNamedImports(b))for(const e of b.elements)if(subprocessNames.has((e.propertyName??e.name).text))children.add(e.name.text);
        if(node.importClause?.name)namespaces.add(node.importClause.name.text);
        if(b&&ts.isNamespaceImport(b))namespaces.add(b.name.text);
      }
      if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.initializer)bindings.set(node.name.text,node.initializer);
      ts.forEachChild(node,collect);
    };collect(source);
    const literals=(node,seen=new Set())=>{
      if(ts.isStringLiteralLike(node))return [node];
      if(ts.isIdentifier(node)&&bindings.has(node.text)&&!seen.has(node.text))return literals(bindings.get(node.text),new Set([...seen,node.text]));
      if(ts.isArrayLiteralExpression(node))return node.elements.flatMap(e=>literals(e,seen));
      return [];
    };
    const walk=node=>{
      if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier)inspect(node.moduleSpecifier,node);
      if(ts.isCallExpression(node)&&node.arguments.length&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||
        ts.isIdentifier(node.expression)&&['require','jiti'].includes(node.expression.text)))inspect(node.arguments[0],node);
      if(ts.isCallExpression(node)){
        const callee=node.expression;
        const subprocess=ts.isIdentifier(callee)&&children.has(callee.text)||ts.isPropertyAccessExpression(callee)&&
          ts.isIdentifier(callee.expression)&&namespaces.has(callee.expression.text)&&subprocessNames.has(callee.name.text);
        if(subprocess)for(const value of node.arguments.slice(0,2).flatMap(arg=>literals(arg))){
          const target=targetOf(value.text,root);
          if(forbidden(target))violations.push({file,line:position(value),kind:'verification-subprocess',specifier:value.text,target});
        }
      }
      if(ts.isStringLiteralLike(node)&&/^--test(?:$|=|-reporter)/.test(node.text))
        violations.push({file,line:position(node),kind:'self-test-command',specifier:node.text,target:'node:test'});
      ts.forEachChild(node,walk);
    };walk(source);
  }
  return {files:files.length,violations,dynamic,
    limitation:'Computed runtime/plugin imports and host-configured subprocess targets require explicit source review; static scan is not proof of their destinations.'};
}
