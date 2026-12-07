import test from 'node:test';
import assert from 'node:assert/strict';
import { fontCatalog, fontIdentity, planFonts, FontResolutionRequired } from '../src/shared/fonts';
import { fontImportSession } from '../src/shared/font-import';
import { importPackage } from '../src/jsdesign/adapter';
import { readHostMessage, type HostMessage } from '../src/shared/messages';
import { node, pkg, text } from './fixtures';

function typography(family='思源黑体 CN',style='Light',postScriptName?:string){
  const t=text();for(const r of t.runs)r.style={...r.style,family,style,postScriptName};
  return node({type:'text',paths:undefined,text:t});
}
test('reported localized Source Han names match table names in both directions with the original weight',()=>{
  for(const [local,english] of [['思源黑体 CN','SourceHanSansCN'],['思源宋体 CN','SourceHanSerifCN']]){
    for(const weight of ['Light','Regular','Medium','Bold','Heavy']){
      const nodes=[typography(local,weight,english+'-'+weight)];
      const table=fontCatalog([{fontName:{family:english+'_family',style:english+'-'+weight}}],'jsdesign');
      const plan=planFonts(nodes,table);assert.equal(plan.prompt.requests.length,0);assert.equal(plan.mapping.get(fontIdentity(nodes[0].text!.runs[0].style))?.node.style,weight);
      const reverse=planFonts([typography(english,weight)],fontCatalog([{family:local,style:weight,postScriptName:english+'-'+weight}],'photoshop'));
      assert.equal(reverse.prompt.requests.length,0);
    }
  }
});
test('font matching uses real PostScript metadata and only documented Source Han names as a narrow table fallback',()=>{
  const nodes=[typography('本地别名','Light','RealFace')];
  assert.equal(planFonts(nodes,fontCatalog([{fontName:{family:'Registered',style:'Light'},postScriptName:'RealFace'}],'jsdesign')).prompt.requests.length,0);
  assert.equal(planFonts([typography('本地别名','Light','SourceHanSansCN-Light')],fontCatalog([{family:'SourceHanSansCN_family',style:'SourceHanSansCN-Light'}],'jsdesign')).prompt.requests.length,0);
  assert.equal(planFonts(nodes,fontCatalog([{family:'Registered',style:'Light'}],'jsdesign')).prompt.requests.length,1);
  const conflicting=typography('思源黑体 CN','Regular','SourceHanSansCN-Light'),faces=fontCatalog(['Light','Regular'].map(style=>({family:'SourceHanSansCN_family',style:'SourceHanSansCN-'+style})),'jsdesign');
  assert.equal(planFonts([conflicting],faces).mapping.get(fontIdentity(conflicting.text!.runs[0].style))?.node.style,'Light');
});
test('region, weight, Noto family and ambiguous faces never get silently substituted',()=>{
  const nodes=[typography('思源黑体 CN','Normal')];
  const catalog=fontCatalog([{family:'SourceHanSansCN',style:'Regular'},{family:'SourceHanSansSC',style:'Normal'},{family:'Noto Sans SC',style:'Normal'}],'jsdesign');
  assert.equal(planFonts(nodes,catalog).prompt.requests.length,1);
  const faces=fontCatalog(['One','Two'].map(postScriptName=>({family:'思源黑体 CN',style:'Normal',postScriptName})),'photoshop');
  const ambiguous=planFonts(nodes,faces);assert.equal(ambiguous.prompt.requests[0].reason,'ambiguous');assert.equal(ambiguous.mapping.size,0);
  nodes[0].text!.runs[1].style.postScriptName='Two';
  assert.equal(planFonts(nodes,faces).mapping.get(fontIdentity(nodes[0].text!.runs[1].style))?.id,'Two');
});
test('font replacement is explicit, complete, diagnosed without artwork content and reported by affected layer',()=>{
  const nodes=[typography('缺失字体','Light'),{...typography('缺失字体','Light'),id:'second',name:'敏感图层名'}],catalog=fontCatalog([{family:'Installed',style:'Regular'}],'jsdesign');
  const before=planFonts(nodes,catalog);assert.equal(before.prompt.requests.length,1);
  const choices={[before.prompt.requests[0].key]:catalog[0].id},after=planFonts(nodes,catalog,choices);
  assert.equal(after.mapping.size,1);assert.equal(after.issues.length,2);assert.ok(after.issues.every(i=>i.severity==='warning'&&i.code==='FONT_SUBSTITUTED'));
  assert.ok(!before.prompt.diagnostics.includes(before.prompt.requests[0].source.family));
  assert.equal(JSON.parse(before.prompt.diagnostics).available,undefined);
  assert.ok(!before.prompt.diagnostics.includes(nodes[0].text!.characters));assert.ok(!before.prompt.diagnostics.includes('敏感图层名'));
  assert.throws(()=>planFonts(nodes,catalog,{[before.prompt.requests[0].key]:'foreign-id'}),/失效/);
});
test('pending imports retry discovery, reject stale IDs, cancel cleanly, and validate choices before native mutation',async()=>{
  const messages:HostMessage[]=[],p=pkg([typography()]);let calls=0,created=0;
  const catalog=fontCatalog([{family:'Available',style:'Regular'}],'jsdesign');
  const session=fontImportSession(m=>messages.push(m),async(p,options)=>{
    calls++;const plan=planFonts(p.nodes,options.catalog||catalog,options.choices);
    if(plan.prompt.requests.length)throw new FontResolutionRequired(catalog,plan.prompt,plan.issues);
    created++;return plan.issues;
  });
  await session.start(p);const first=messages[messages.length-1] as Extract<HostMessage,{type:'fonts-required'}>;
  await assert.rejects(session.handle({type:'confirm-fonts',requestId:first.requestId,choices:{}}),/每项/);assert.equal(calls,1);assert.equal(created,0);
  await session.handle({type:'retry-fonts',requestId:first.requestId});const second=messages[messages.length-1] as typeof first;
  assert.notEqual(second.requestId,first.requestId);
  await assert.rejects(session.handle({type:'confirm-fonts',requestId:first.requestId,choices:{}}),/过期/);assert.equal(created,0);
  await session.handle({type:'cancel-fonts',requestId:second.requestId});assert.equal(session.waiting,false);assert.equal(created,0);
  await session.start(p);const third=messages[messages.length-1] as typeof first;
  await session.handle({type:'confirm-fonts',requestId:third.requestId,choices:{[third.prompt.requests[0].key]:catalog[0].id}});
  assert.equal(session.waiting,false);assert.equal(created,1);assert.equal(messages[messages.length-1]?.type,'complete');
});
test('confirmed replacement loads fonts before creating the whole native artboard and rolls back descendants on failure',async()=>{
  const p=pkg([node({id:'board',type:'frame',paths:undefined,children:[typography('Missing'),node({id:'vector'})]})]);
  const created:any[]=[],assigned:any[]=[],previous:any[]=[{id:'old'}];let broken=false;
  const make=(type:string)=>{const n:any={type,children:[],resize(){},appendChild(c:any){this.children.push(c);},remove(){this.removed=true;},setRangeFontName(_a:number,_b:number,f:any){assigned.push(f);}};
    for(const method of ['setRangeFontSize','setRangeFills','setRangeLetterSpacing','setRangeLineHeight','setRangeTextDecoration'])n[method]=()=>{};
    created.push(n);if(type==='vector'&&broken)Object.defineProperty(n,'vectorPaths',{set(){throw new Error('native failure');}});return n;};
  const host:any={currentPage:{selection:previous,appendChild(){}},viewport:{scrollAndZoomIntoView(){}},listAvailableFontsAsync:async()=>[{family:'Available_family',style:'Available-Regular'}],loadFontAsync:async()=>{},createFrame:()=>make('frame'),createText:()=>make('text'),createVector:()=>make('vector')};
  let required!:FontResolutionRequired;
  await assert.rejects(importPackage(host,p),e=>{required=e as FontResolutionRequired;return e instanceof FontResolutionRequired;});assert.equal(created.length,0);
  const options={catalog:required.catalog,choices:{[required.prompt.requests[0].key]:required.catalog[0].id}};
  host.loadFontAsync=async()=>{throw new Error('font rejected');};
  await assert.rejects(importPackage(host,p,undefined,options),/font rejected/);assert.equal(created.length,0);
  host.loadFontAsync=async()=>{};await importPackage(host,p,undefined,options);
  assert.deepEqual(created.map(n=>n.type),['frame','text','vector']);assert.equal(created[0].children.length,2);assert.equal(created[1].characters,p.nodes[0].children[0].text!.characters);
  assert.ok(assigned.every(f=>f.family==='Available'&&f.style==='Regular'));
  created.length=0;broken=true;host.currentPage.selection=previous;
  await assert.rejects(importPackage(host,p,undefined,options),/native failure/);assert.equal(created.length,3);assert.ok(created.every(n=>n.removed));assert.deepEqual(host.currentPage.selection,previous);
});
test('font prompt transport rejects malformed controls before DOM dispatch',()=>{
  const prompt=planFonts([typography()],fontCatalog([],'jsdesign')).prompt;
  assert.equal(readHostMessage({pluginMessage:{type:'fonts-required',requestId:1,prompt}})?.type,'fonts-required');
  assert.equal(readHostMessage({pluginMessage:{type:'fonts-required',requestId:1,prompt:{...prompt,fonts:[{id:'x',family:{html:'bad'},style:'R'}]}}}),undefined);
});

test('near-weight suggestions require confirmation; saved choices expire and exact matches win',()=>{
  const nodes=[typography('思源黑体 CN','Normal')],faces=fontCatalog([{family:'SourceHanSansCN',style:'Regular'}],'jsdesign');
  const suggested=planFonts(nodes,faces);assert.equal(suggested.mapping.size,0);assert.equal(suggested.prompt.requests[0].suggested,faces[0].id);
  const key=suggested.prompt.requests[0].key;
  const remembered=planFonts(nodes,faces,{}, {[key]:faces[0].id});assert.equal(remembered.prompt.requests.length,0);assert.match(remembered.issues[0].message,/已保存/);
  assert.equal(planFonts(nodes,faces,{}, {[key]:'removed'}).prompt.requests.length,1);
  const complete=fontCatalog([{family:'SourceHanSansCN',style:'Regular'},{family:'SourceHanSansCN',style:'Normal'}],'jsdesign');
  const exact=planFonts(nodes,complete,{}, {[key]:faces[0].id});assert.equal(exact.mapping.get(key)?.node.style,'Normal');assert.equal(exact.issues.length,0);
});
