import ts from 'typescript';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
export const ROOT=path.resolve(import.meta.dirname,'..');
export const MANIFEST_ROOT=path.join(ROOT,'packages/tool-registry/src/tools');
function literal(n){
 if(ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n))return n.text;if(ts.isNumericLiteral(n))return Number(n.text);
 if(n.kind===ts.SyntaxKind.TrueKeyword)return true;if(n.kind===ts.SyntaxKind.FalseKeyword)return false;
 if(ts.isArrayLiteralExpression(n))return n.elements.map(literal);
 if(ts.isObjectLiteralExpression(n))return Object.fromEntries(n.properties.map(p=>{if(!ts.isPropertyAssignment(p))throw Error('Metadata must use literal properties');return[p.name.text,literal(p.initializer)];}));
 throw Error('Nonliteral portable metadata: '+n.getText());
}
export function readManifests(){const seen=new Set();return readdirSync(MANIFEST_ROOT).sort().map(id=>{
 const file=path.join(MANIFEST_ROOT,id,`${id}.manifest.ts`);const sf=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
 const decl=sf.statements.find(ts.isVariableStatement)?.declarationList.declarations.find(d=>d.name.getText(sf)==='manifest');if(!decl?.initializer)throw Error('Missing manifest: '+file);
 const metadata=literal(decl.initializer);if(metadata.id!==id||seen.has(metadata.id))throw Error('Duplicate or mismatched ID: '+file);seen.add(id);
 if(metadata.load||metadata.settingsSection?.load)throw Error('Metadata contains an app loader: '+id);return{file,metadata};
});}

/** Hand-written SEO copy (PD-209): the `seo` literal of each `<id>/<id>.seo.ts`, keyed by tool id. Kept out of the manifest so the browser bundle never carries it. */
export function readSeoCopies(manifests){
 const ids=new Set(manifests.map(m=>m.metadata.id)),copies=new Map();
 for(const id of readdirSync(MANIFEST_ROOT).sort())for(const name of readdirSync(path.join(MANIFEST_ROOT,id)).filter(n=>n.endsWith('.seo.ts'))){
  if(name!==`${id}.seo.ts`||!ids.has(id))throw Error(`Unexpected SEO copy file (must be <id>/<id>.seo.ts of a registered tool): ${id}/${name}`);
  const file=path.join(MANIFEST_ROOT,id,name),sf=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
  const decl=sf.statements.find(ts.isVariableStatement)?.declarationList.declarations.find(d=>d.name.getText(sf)==='seo');if(!decl?.initializer)throw Error('Missing seo export: '+file);
  copies.set(id,literal(decl.initializer));
 }
 return copies;
}
