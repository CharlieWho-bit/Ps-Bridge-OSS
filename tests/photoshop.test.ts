import test from 'node:test';
import assert from 'node:assert/strict';
import { textDescriptor, layerProperties } from '../src/photoshop/descriptors';
import { readTextDescriptor, resolveFonts, preflightPhotoshop, importPackage, exportSelection } from '../src/photoshop/adapter';
import type { Issue } from '../src/shared/model';
import { readAsset, pixelAsset } from '../src/shared/pixels';
import { apply, multiply, bounds } from '../src/shared/geometry';
import type { Matrix, TextData } from '../src/shared/model';
import { fontIdentity } from '../src/shared/fonts';
import { node, pkg, text } from './fixtures';
import { OperationCancelled } from '../src/shared/protocol';
test('PS text descriptor preserves fonts, ranges, tracking, leading and alignment',()=>{
  const t=text(),fonts=new Map([[fontIdentity(t.runs[0].style),'ExampleSans-Regular'],[fontIdentity(t.runs[1].style),'ExampleSans-Bold']]);
  const d=textDescriptor(t,[0,1,-1,0,10,20],300,80,fonts);
  assert.deepEqual(d.textStyleRange.map((r:any)=>r.textStyle.fontPostScriptName),['ExampleSans-Regular','ExampleSans-Bold']);
  assert.equal(d.textStyleRange[1].from,4);assert.equal(d.textStyleRange[0].textStyle.tracking,50);assert.equal(d.textStyleRange[0].textStyle.leading._value,30);
  assert.equal(d.paragraphStyleRange[0].paragraphStyle.align._value,'center');assert.equal(d.transform.xy,-1);
});
test('jsDesign fractional tracking reaches Photoshop as integer thousandths of an em',()=>{
  const t=text();
  t.runs[0].style.tracking=50.00000000000001;
  t.runs[1].style.tracking=-75.57971390816623;
  const d=textDescriptor(t,[1,0,0,1,0,0],300,80,new Map());
  assert.deepEqual(d.textStyleRange.map((r:any)=>r.textStyle.tracking),[50,-76]);
});
test('fully transparent layers remain fully transparent',()=>{assert.equal(layerProperties(node({opacity:0})).opacity._value,0);});
test('PS text reader preserves multiple styles instead of the first only',()=>{
  const n=node({type:'text'}),t=text(),fonts=new Map([[fontIdentity(t.runs[0].style),'ExampleSans-Regular'],[fontIdentity(t.runs[1].style),'ExampleSans-Bold']]);
  const read=readTextDescriptor({textKey:textDescriptor(t,[1,0,0,1,10,20],300,80,fonts)},n);
  assert.equal(read.characters,t.characters);assert.equal(read.runs.length,2);assert.equal(read.runs[1].style.postScriptName,'ExampleSans-Bold');assert.equal(read.align,'center');
});
test('fonts are matched exactly; missing fonts produce named issues',()=>{
  const issues:Issue[]=[],n=node({type:'text',text:text()});
  const fonts=resolveFonts([n],[{family:'Example Sans',style:'Regular',postScriptName:'ExampleSans-Regular'}],issues);
  assert.equal(fonts.get(fontIdentity(n.text!.runs[0].style)),'ExampleSans-Regular');assert.equal(issues.length,1);assert.match(issues[0].message,/Bold/);
});
test('PS matching prefers PostScript identity and never guesses another language or weight',()=>{
  const t=text();for(const r of t.runs)r.style={...r.style,family:'SourceHanSansCN_family',style:'SourceHanSansCN-Medium'};
  const fonts=[{family:'SourceHanSansCN',style:'Medium',postScriptName:'SourceHanSansCN-Medium'},{family:'SourceHanSansSC',style:'Medium',postScriptName:'SC'}],issues:Issue[]=[];
  assert.equal(resolveFonts([node({type:'text',text:t})],fonts,issues).size,1);assert.equal(issues.length,0);
  t.runs[0].style.postScriptName='SC';
  assert.equal(resolveFonts([node({type:'text',text:t})],fonts,[]).get(fontIdentity(t.runs[0].style)),'SC');
  t.runs[0].style.postScriptName=undefined;t.runs[0].style.style='Bold';
  resolveFonts([node({type:'text',text:t})],fonts,issues);assert.equal(issues[0].code,'FONT_MISSING');
});

test('distinct PostScript faces sharing family and style keep their separate rich-text identities',()=>{
  const t=text();for(let i=0;i<t.runs.length;i++)t.runs[i].style={...t.runs[i].style,style:'Regular',postScriptName:'Face-'+i};
  const fonts=t.runs.map(r=>({family:r.style.family,style:r.style.style,postScriptName:r.style.postScriptName})),issues:Issue[]=[];
  const map=resolveFonts([node({type:'text',text:t})],fonts,issues),d=textDescriptor(t,[1,0,0,1,0,0],100,100,map);
  assert.deepEqual(d.textStyleRange.map((r:any)=>r.textStyle.fontPostScriptName),['Face-0','Face-1']);assert.equal(issues.length,0);
  for(const r of t.runs)delete r.style.postScriptName;
  assert.equal(resolveFonts([node({type:'text',text:t})],fonts,issues).size,0);
  assert.equal(issues.length,1);assert.equal(issues[0].code,'FONT_AMBIGUOUS');
});

test('transparent PNG margins retain their geometric origin under PS scaling and rotation',async()=>{
  for(const world of [[1,0,0,1,100,200],[0,1,-1,0,100,200]] as Matrix[]){
    let m:Matrix=[1,0,0,1,0,0];const pixels=new Uint8Array(3*3*4);pixels.set([10,20,30,255],16);
    const layer:any={id:7,visible:true,parent:null,
      get boundsNoEffects(){return bounds([{width:1,height:1,transform:multiply(m,[1,0,0,1,1,1])}]);},
      async scale(x:number,y:number){const b=this.boundsNoEffects;const a:Matrix=[x/100,0,0,y/100,b.left*(1-x/100),b.top*(1-y/100)];m=multiply(a,m);},
      async rotate(degrees:number){const b=this.boundsNoEffects,r=degrees*Math.PI/180,c=Math.cos(r),s=Math.sin(r);m=multiply([c,s,-s,c,b.left-c*b.left+s*b.top,b.top-s*b.left-c*b.top],m);},
      async translate(x:number,y:number){m=multiply([1,0,0,1,x,y],m);}};
    const doc:any={id:1,mode:'RGB',bitsPerChannel:8,layers:[layer],activeLayers:[],createPixelLayer:async()=>layer};
    const host:any={app:{fonts:[],documents:[doc],activeDocument:doc},action:{batchPlay:async(ds:any[])=>ds.map(()=>({}))},
      core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async()=>{}}})},
      constants:{AnchorPosition:{TOPLEFT:'topLeft'}},imaging:{createImageDataFromBuffer:async()=>({dispose(){}}),putPixels:async()=>{}}};
    const p=pkg([node({type:'image',paths:undefined,asset:'a',width:6,height:9,transform:world})]);p.assets.a=pixelAsset(pixels,3,3,4);
    await importPackage(host,p);
    const point:[number,number]=[1.25,1.5],expected=apply(multiply(world,[2,0,0,3,0,0]),point),actual=apply(m,point);
    assert.ok(actual.every((v,i)=>Math.abs(v-expected[i])<1e-7),JSON.stringify({world,expected,actual}));
  }
});
test('unverified gradients and nested artboards are blocked before import',()=>{
  const n=node({type:'frame',paths:undefined,children:[node({id:'inner',type:'frame',clipsContent:true,children:[node({id:'overflow'})]})],fills:[{type:'gradient',kind:'linear',transform:[1,0,0,1,0,0],opacity:1,stops:[{position:0,color:{r:0,g:0,b:0,a:1}},{position:1,color:{r:1,g:1,b:1,a:1}}]}]});
  const codes=preflightPhotoshop(pkg([n]),false).map(i=>i.code);assert.ok(codes.includes('STYLE_EXPERIMENTAL'));assert.ok(codes.includes('NESTED_ARTBOARD'));
});
test('missing fonts cause no Photoshop document mutation',async()=>{
  let calls=0;const host:any={app:{fonts:[],documents:[]},core:{executeAsModal:()=>{calls++;}},action:{},imaging:{},constants:{}};
  await assert.rejects(importPackage(host,pkg([node({type:'text',text:text()})])),/无法保持可编辑/);assert.equal(calls,0);
});
test('preflight detects transforms and artboards inherited through groups',()=>{
  const n=node({type:'group',paths:undefined,transform:[2,0,0,2,0,0],children:[node({id:'stroke',stroke:{width:2,paint:{type:'solid',color:{r:0,g:0,b:0,a:1}},align:'center',cap:'butt',join:'miter',dash:[]}})]});
  assert.ok(preflightPhotoshop(pkg([n])).some(i=>i.code==='STROKE_TRANSFORM'));
  const frame=node({type:'frame',paths:undefined,children:[node({id:'group',type:'group',paths:undefined,children:[node({id:'nested',type:'frame',paths:undefined,clipsContent:true,children:[node({id:'overflow'})]})]})]});
  assert.ok(preflightPhotoshop(pkg([frame])).some(i=>i.code==='NESTED_ARTBOARD'));
});
test('nested frames use groups if their clipping does not change visible content',()=>{
  const leaf=node({id:'leaf',width:10,height:10,transform:[1,0,0,1,110,0]});
  const group=node({id:'group',type:'group',width:20,height:20,transform:[1,0,0,1,0,0],children:[leaf]});
  const inner=node({id:'inner',type:'frame',transform:[1,0,0,1,0,0],clipsContent:false,children:[group]});
  const outer=node({id:'outer',type:'frame',clipsContent:false,children:[inner]});
  const issues=preflightPhotoshop(pkg([outer]));
  assert.deepEqual(issues.map(i=>[i.nodeId,i.code,i.severity]),[
    ['outer','FRAME_AS_GROUP','warning'],['inner','FRAME_AS_GROUP','warning'],
  ]);
  inner.clipsContent=true;
  assert.ok(preflightPhotoshop(pkg([outer])).some(i=>i.nodeId==='inner'&&i.code==='NESTED_ARTBOARD'&&i.severity==='error'));
  leaf.transform[4]=10;
  assert.ok(preflightPhotoshop(pkg([outer])).some(i=>i.nodeId==='inner'&&i.code==='FRAME_AS_GROUP'&&i.severity==='warning'));
});
test('PS text origins include click point and font metrics convert points at 300 PPI',()=>{
  const n=node({type:'text'});
  const t=readTextDescriptor({textKey:{textKey:'A',textClickPoint:{horizontal:{_unit:'percentUnit',_value:25},vertical:{_unit:'percentUnit',_value:50}},transform:{xx:1,yy:1,tx:2,ty:3},textStyleRange:[{from:0,to:1,textStyle:{size:{_unit:'pointsUnit',_value:12}}}]}},n,{width:800,height:600,resolution:300});
  assert.equal(t.runs[0].style.size,50);assert.deepEqual(n.transform,[1,0,0,1,202,303]);
});
test('a native creation failure rolls back the Photoshop history transaction',async()=>{
  const history:any[]=[];
  const host:any={app:{fonts:[],documents:[1],activeDocument:{id:1,mode:'RGB',bitsPerChannel:8,activeLayers:[],layers:[],pathItems:{add(){}}},SubPathInfo:class{},PathPointInfo:class{}},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='make'?{_obj:'error',message:'模拟创建失败'}:{})},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>42,resumeHistory:async(id:number,commit:boolean)=>history.push([id,commit])}})},constants:{ShapeOperation:{SHAPEADD:'add'},PointKind:{SMOOTHPOINT:'smooth'},PathKind:{VECTORMASK:'vectorMask'}},imaging:{}};
  await assert.rejects(importPackage(host,pkg()),/模拟创建失败/);assert.deepEqual(history,[[42,false]]);
});
test('Photoshop defers failed new-document cleanup to the modal host and preserves the original failure',async()=>{
  const calls:string[]=[];
  const doc={id:17,layers:[],activeLayers:[],async createLayerGroup(){throw new Error('original create failure');},
    closeWithoutSaving(){assert.fail('Cancelled modal scope must use native auto-close');}};
  const host:any={app:{documents:[],async createDocument(){return doc;}},core:{executeAsModal:async(run:any)=>{
    let registered=false;
    try{return await run({hostControl:{
      async registerAutoCloseDocument(id:number){assert.equal(id,17);registered=true;calls.push('register');},
      async unregisterAutoCloseDocument(){registered=false;calls.push('keep');},
      async suspendHistory(){return 0;},
      async resumeHistory(id:number,commit:boolean){assert.equal(id,0);assert.equal(commit,false);calls.push('rollback');throw new Error('native modal cancelled');},
    }});}finally{if(registered)calls.push('close');}
  }}};
  await assert.rejects(importPackage(host,pkg([node({type:'group',paths:undefined,fills:[]})])),/original create failure/);
  assert.deepEqual(calls,['register','rollback','close']);
});
for(const autoMask of [true,false]){
  test(`Photoshop preserves corners and curved handles in the resulting mask (auto mask: ${autoMask})`,async()=>{
    let pathName:string,contours:any[],selected=false,removed=false,attached=false;
    const actions:any[]=[],old={id:9,name:'矢量',visible:true},layer={id:10,name:old.name,visible:true,parent:null};
    const doc:any={id:1,mode:'RGB',bitsPerChannel:8,activeLayers:[old],layers:[old],pathItems:{add:(name:string,native:any[])=>{
      pathName=name;
      contours=native;
      // The real host can return a value without any PathItem methods.
      return {};
    }}};
    const host:any={app:{fonts:[],documents:[doc],activeDocument:doc,SubPathInfo:class{},PathPointInfo:class{}},
      constants:{ShapeOperation:{SHAPEADD:'add',SHAPESUBTRACT:'subtract',SHAPEXOR:'xor'},PointKind:{SMOOTHPOINT:'smooth',CORNERPOINT:'corner'},PathKind:{VECTORMASK:'vectorMask'}},
      action:{batchPlay:async(ds:any[])=>ds.map(d=>{
        actions.push(d);
        if(d._obj==='select'&&d._target[0]._ref==='path'){
          assert.equal(d._target[0]._name,pathName);
          selected=true;
        }
        if(d._obj==='make'&&d._target[0]._ref==='contentLayer'){
          assert.ok(selected,'fill creation must already have a vector boundary');
          doc.layers.push(layer);
          // Some host states keep a previous layer active and omit the new ID.
          return {};
        }
        if(d._obj==='make'&&d.at?._value==='vectorMask'){
          assert.equal(d._target[1]._id,10);
          assert.equal(d.using._name,pathName);
          attached=true;
        }
        if(d._obj==='delete'){
          assert.equal(d._target[0]._name,pathName);
          removed=true;
        }
        if(d._obj==='get'){
          if(d._target[0]._property==='pathContents'){
            const xy=([horizontal,vertical]:number[])=>({horizontal,vertical});
            return {pathContents:{pathComponents:[{subpathListKey:contours!.map(c=>({
              points:c.entireSubPath.map((p:any)=>({
                // Match the inversion observed in Photoshop's mask readback.
                anchor:xy(p.anchor),backward:xy(p.rightDirection),forward:xy(p.leftDirection),
              })),
            }))}]}};
          }
          assert.equal(d._target[0]._id,10);return {hasVectorMask:autoMask};
        }
        return {};
      })},core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async()=>{}}})},imaging:{}};
    await importPackage(host,pkg([node({name:old.name,opacity:0,paths:[{d:'M50 0L100 40L50 80L0 40Z M0 0C5 0 15 10 20 10C25 10 35 10 40 20C42 26 48 30 50 30',winding:'nonzero'}]})]));
    assert.deepEqual(contours![0].entireSubPath.map((p:any)=>p.anchor),[[60,20],[110,60],[60,100],[10,60]]);
    assert.deepEqual(contours![0].entireSubPath.map((p:any)=>p.kind),['corner','corner','corner','corner']);
    assert.deepEqual(contours![1].entireSubPath.map((p:any)=>p.kind),['corner','smooth','corner','corner']);
    const {layoutDiagnostics}=await import('../src/shared/diagnostics');
    const [entry]=JSON.parse(layoutDiagnostics()).entries;
    assert.equal(entry.pathReadback,true);
    assert.equal(entry.pathIndexedDelta.anchor,0);
    assert.equal(entry.pathIndexedDelta.handle,0);
    assert.ok(entry.pathIndexedDelta.swappedHandle>0);
    assert.equal(attached,!autoMask);
    assert.equal(removed,true);
    const set=actions.find(d=>d._obj==='set'&&d.to?._obj==='layer');
    assert.equal(set._target[0]._id,10);
    assert.equal(set.to.opacity._value,0);
  });
}
test('Photoshop pixel capture explicitly preserves alpha and disposes its buffer',async()=>{
  let disposed=false;const pixels=new Uint8Array([11,22,33,0]);
  const layer={id:7,name:'透明素材',kind:'pixel',opacity:100,visible:false,parent:{id:1}};
  const host:any={app:{fonts:[],documents:[1],activeDocument:{id:1,mode:'RGB',bitsPerChannel:8,width:100,height:100,activeLayers:[layer]}},constants:{LayerKind:{PIXEL:'pixel'}},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?{bounds:{left:10,top:20,right:11,bottom:21},mode:{_value:'normal'}}:{})},
    core:{executeAsModal:async(fn:any)=>fn({})},imaging:{getPixels:async(options:any)=>{assert.equal(options.applyAlpha,false);return {sourceBounds:{left:10,top:20},imageData:{width:1,height:1,components:4,getData:async()=>pixels,dispose:()=>{disposed=true;}}};}}};
  const p=await exportSelection(host);assert.equal(disposed,true);assert.equal(p.nodes[0].visible,false);assert.deepEqual(readAsset(p.assets[p.nodes[0].asset!]),pixels);
});

test('PS copy retries empty-region reads and only skips confirmed empty pixel layers',async()=>{
  const layers=[
    {id:7,name:'空像素层',kind:'pixel',opacity:100,visible:true},
    {id:8,name:'画布外像素层',kind:'pixel',opacity:100,visible:true},
  ];
  const doc={id:1,mode:'RGB',bitsPerChannel:8,width:100,height:100,activeLayers:layers,layers};
  const calls:any[]=[];
  let failWholeLayer=false;
  const host:any={app:{documents:[doc],activeDocument:doc},constants:{LayerKind:{NORMAL:'pixel'}},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?{boundsNoEffects:d._target[0]._id===7
      ?{left:0,top:0,right:0,bottom:0}:{left:-20,top:5,right:-19,bottom:6}}:{})},
    core:{executeAsModal:async(fn:any)=>fn({})},imaging:{getPixels:async(options:any)=>{
      calls.push([options.layerID,options.sourceBounds]);
      if(options.layerID===7||options.sourceBounds||failWholeLayer)throw new Error('grabPixels: got invalid empty image region');
      return {sourceBounds:{left:-20,top:5,right:-19,bottom:6},imageData:{
        width:1,height:1,components:4,getData:async()=>new Uint8Array([10,20,30,255]),dispose(){},
      }};
    }}};
  const result=await exportSelection(host);
  assert.equal(result.issues.find(i=>i.code==='EMPTY_PIXEL_LAYER')?.severity,'warning');
  assert.deepEqual(result.nodes.map(n=>[n.id,n.transform]),[['8',[1,0,0,1,-20,5]]]);
  assert.deepEqual(result.sourceCanvases?.[0].nodeIds,['8']);
  assert.deepEqual(calls.filter(([id])=>id===7),[[7,undefined]]);
  assert.deepEqual(calls.filter(([id])=>id===8),[[8,{left:-20,top:5,right:-19,bottom:6}],[8,undefined]]);
  doc.activeLayers=[layers[0]];
  await assert.rejects(exportSelection(host),(error:any)=>error.issues?.[0]?.code==='EMPTY_PIXEL_LAYER'&&error.issues[0].severity==='error');
  doc.activeLayers=[layers[1]];failWholeLayer=true;
  await assert.rejects(exportSelection(host),(error:any)=>error.issues?.[0]?.code==='PIXEL_REGION_UNREADABLE'&&error.issues[0].severity==='error');
});

test('PS CRLF normalization translates style offsets without cutting the following emoji',()=>{
  const t=readTextDescriptor({textKey:{textKey:'A\r\n🙂B',textStyleRange:[{from:0,to:3,textStyle:{fontName:'A',size:12}},{from:3,to:6,textStyle:{fontName:'B',size:20}}]}},node());
  assert.equal(t.characters,'A\n🙂B');assert.deepEqual(t.runs.map(r=>[r.from,r.to,r.style.family]),[[0,2,'A'],[2,5,'B']]);
});

test('Photoshop paste resets the preceding layout report and records only numeric target geometry',async()=>{
  const {resetLayoutDiagnostics,recordLayout,layoutDiagnostics}=await import('../src/shared/diagnostics');
  resetLayoutDiagnostics('previous-export');recordLayout({oldOperation:true});
  const t=text();for(const r of t.runs)r.style={...r.style,family:'Installed',style:'Regular',postScriptName:'Installed-Regular'};
  const layer={id:7,name:'private-name',boundsNoEffects:{left:10,top:20,right:30,bottom:40,secret:'private-metadata'}};
  const doc={id:1,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[],createTextLayer:async()=>layer};
  const host:any={app:{documents:[doc],activeDocument:doc,fonts:[{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'}],SolidColor:class{rgb={};}},core:{executeAsModal:async(fn:any)=>fn({})},action:{batchPlay:async(ds:any[])=>ds.map(()=>({}))},constants:{}};
  await importPackage(host,pkg([node({type:'text',text:t,paths:undefined})]));const raw=layoutDiagnostics(),report=JSON.parse(raw);
  assert.equal(report.host,'photoshop-import');assert.equal(report.entries.length,1);assert.deepEqual(report.entries[0].targetBounds,{x:10,y:20,width:20,height:20});assert.equal(report.entries[0].nodeId,'node-1');assert.equal(report.entries[0].parentId,null);assert.equal(report.entries[0].align,'center');
  assert.ok(!raw.includes('oldOperation'));assert.ok(!raw.includes('private-name'));assert.ok(!raw.includes('private-metadata'));assert.ok(!raw.includes(t.characters));
});

test('Photoshop cancellation rolls back a partially created group transaction',async()=>{
  const history:any[]=[];let id=10;
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,activeLayers:[],layers:[],createLayerGroup:async({name}:any)=>{const layer={id:++id,name,parent:null};doc.layers.push(layer);return layer;}};
  const host:any={app:{fonts:[],documents:[doc],activeDocument:doc},action:{batchPlay:async()=>[{}]},constants:{},imaging:{},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>42,resumeHistory:async(id:number,commit:boolean)=>history.push([id,commit])}})}};
  const p=pkg([node({type:'group',paths:undefined,fills:[],children:[node({id:'child'})]})]);let checks=0;
  await assert.rejects(importPackage(host,p,()=>{},{shouldCancel:()=>++checks>1}),e=>e instanceof OperationCancelled);
  assert.deepEqual(history,[[42,false]]);
});
test('Photoshop export no longer enumerates the installed font list for text layers',async()=>{
  let fontReads=0;
  const fonts=[{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'}];
  const layer=(id:number,name:string)=>({id,name,parent:null,opacity:100,visible:true,kind:'text'});
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,width:400,height:300,title:'doc',activeLayers:[layer(7,'a'),layer(8,'b')]};
  const descriptor={bounds:{left:0,top:0,right:100,bottom:30},mode:{_value:'normal'},textKey:{textKey:'AB',textStyleRange:[{from:0,to:2,textStyle:{fontName:'Installed',fontSize:12,fontPostScriptName:'Installed-Regular'}}]}};
  const host:any={app:{get fonts(){fontReads++;return fonts;},documents:[doc],activeDocument:doc},constants:{},
    action:{batchPlay:async(ds:any[])=>ds.map(()=>descriptor)},core:{executeAsModal:async(fn:any)=>fn({})},imaging:{}};
  const p=await exportSelection(host);
  assert.equal(p.nodes.length,2);assert.deepEqual(p.nodes.map(n=>n.text!.runs[0].style.family),['Installed','Installed']);
  assert.equal(fontReads,0);
});

test('scaled jsDesign text keeps its visual size by scaling font metrics and normalizing the transform',async()=>{
  const t:TextData={characters:'AB',align:'left',mode:'box',layout:'fixed',runs:[{from:0,to:2,style:{family:'Installed',style:'Regular',postScriptName:'Installed-Regular',size:40,color:{r:0,g:0,b:0,a:1},tracking:0,leading:48,underline:false,strike:false}}]};
  const n=node({type:'text',paths:undefined,text:t,width:100,height:50,transform:[0.5,0,0,0.5,10,20]});
  let created:any;const actions:any[]=[];
  const layer:any={id:7,visible:true,parent:null,boundsNoEffects:{left:10,top:20,right:60,bottom:45}};
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[],createTextLayer:async(o:any)=>{created=o;doc.activeLayers=[layer];return layer;}};
  const host:any={app:{documents:[doc],activeDocument:doc,fonts:[{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'}],SolidColor:class{rgb:any={};}},constants:{},
    action:{batchPlay:async(ds:any[])=>{actions.push(...ds);return ds.map(()=>({}));}},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async()=>{}}})},imaging:{}};
  await importPackage(host,pkg([n]));
  assert.equal(created.fontSize,20);
  const set=actions.find(action=>action.to?.textStyleRange);
  assert.equal(set.to.textStyleRange[0].textStyle.size._value,20);
  assert.equal(set.to.textStyleRange[0].textStyle.leading._value,24);
  assert.deepEqual({xx:set.to.transform.xx,xy:set.to.transform.xy,yx:set.to.transform.yx,yy:set.to.transform.yy,tx:set.to.transform.tx,ty:set.to.transform.ty},{xx:1,xy:0,yx:0,yy:1,tx:10,ty:20});
  assert.equal(set.to.textShape[0].bounds.right._value,50);assert.equal(set.to.textShape[0].bounds.bottom._value,25);
});
test('non-uniform or mirrored text transforms are blocked before native creation',()=>{
  const t:TextData={characters:'AB',align:'left',mode:'box',layout:'fixed',runs:[{from:0,to:2,style:{family:'Installed',style:'Regular',size:40,color:{r:0,g:0,b:0,a:1},tracking:0,leading:48,underline:false,strike:false}}]};
  for(const transform of [[1,0,0,0.5,0,0],[-1,0,0,1,0,0],[1,0.2,0,1,0,0]] as Matrix[])assert.ok(preflightPhotoshop(pkg([node({type:'text',paths:undefined,text:t,transform})])).some(i=>i.code==='TEXT_TRANSFORM'));
});
test('Photoshop reparenting restores distinct text positions after the host centers them',async()=>{
  const groupLayer:any={id:20,name:'outer',kind:'group',parent:null,layers:[],visible:true,opacity:100};
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[],
    createLayerGroup:async()=>{doc.layers.push(groupLayer);return groupLayer;},
    createTextLayer:async({position}:any)=>{
      const layer:any={id:21+doc.layers.length,parent:null,visible:true,
        boundsNoEffects:{left:position.x,top:position.y,right:position.x+50,bottom:position.y+30},
        async move(parent:any){
          this.parent=parent;parent.layers.push(this);
          this.boundsNoEffects={left:475,top:485,right:525,bottom:515};
        },
        async translate(x:number,y:number){
          const b=this.boundsNoEffects;
          this.boundsNoEffects={left:b.left+x,top:b.top+y,right:b.right+x,bottom:b.bottom+y};
        },
      };
      doc.layers.push(layer);
      return layer;
    }};
  const host:any={app:{documents:[doc],activeDocument:doc,fonts:[
    {family:'Example Sans',style:'Regular',postScriptName:'ExampleSans-Regular'},
    {family:'Example Sans',style:'Bold',postScriptName:'ExampleSans-Bold'},
  ],SolidColor:class{rgb:any={};}},constants:{ElementPlacement:{PLACEINSIDE:'inside'}},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>{assert.notEqual(d._obj,'make','no temporary fill should be created');return {};})},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async()=>{}}})},imaging:{}};
  const children=[
    node({id:'title',type:'text',paths:undefined,text:text(),transform:[1,0,0,1,10,20]}),
    node({id:'price',type:'text',paths:undefined,text:text(),transform:[1,0,0,1,70,60]}),
  ];
  const payload=pkg([node({id:'group',type:'frame',clipsContent:false,paths:undefined,fills:[],transform:[1,0,0,1,100,200],children})]);
  const issues=await importPackage(host,payload);
  assert.ok(issues.some(entry=>entry.code==='FRAME_AS_GROUP'&&entry.severity==='warning'));
  assert.equal(issues.some(entry=>entry.code==='POSITION_DRIFT'),false);
  assert.deepEqual(groupLayer.layers.map((layer:any)=>[layer.boundsNoEffects.left,layer.boundsNoEffects.top]),[[110,220],[170,260]]);
  const {layoutDiagnostics}=await import('../src/shared/diagnostics');
  const entries=JSON.parse(layoutDiagnostics()).entries;
  const title=entries.find((entry:any)=>entry.type==='text' && entry.sourceTransform[4]===10);
  assert.equal(title.parentId,entries.find((entry:any)=>entry.type==='frame').nodeId);
  assert.deepEqual(title.moveAfter,{x:475,y:485,width:50,height:30});
  assert.deepEqual(title.correction,[-365,-265]);
});

test('jsDesign artboard at (-29286, 2122) imports relative to the native PS artboard, even if PS moves it',async()=>{
  let nextId=10,requested:any;
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[]};
  const add=(name:string,x:number,y:number,w:number,h:number)=>{
    const layer:any={id:nextId++,name,parent:null,layers:[],boundsNoEffects:{left:x,top:y,right:x+w,bottom:y+h},
      async move(parent:any){this.parent=parent;parent.layers.push(this);this.translate(99-this.boundsNoEffects.left,88-this.boundsNoEffects.top);},
      async translate(dx:number,dy:number){const b=this.boundsNoEffects;this.boundsNoEffects={left:b.left+dx,top:b.top+dy,right:b.right+dx,bottom:b.bottom+dy};},
      async delete(){doc.layers=doc.layers.filter((item:any)=>item!==this);}};
    doc.layers.unshift(layer);doc.activeLayers=[layer];return layer;
  };
  const old=add('已有画板',0,0,800,900);
  doc.createPixelLayer=async({name}:any)=>add(name,0,0,2,2);
  doc.createTextLayer=async({name,position}:any)=>add(name,position.x-20,position.y-15,40,20);
  const rect=(left:number,top:number,width:number,height:number)=>({artboard:{artboardRect:{left,top,right:left+width,bottom:top+height}}});
  const host:any={app:{documents:[doc],activeDocument:doc,fonts:[
    {family:'Example Sans',style:'Regular',postScriptName:'ExampleSans-Regular'},
    {family:'Example Sans',style:'Bold',postScriptName:'ExampleSans-Bold'},
  ],SolidColor:class{rgb:any={};}},constants:{ElementPlacement:{PLACEINSIDE:'inside'}},
  action:{batchPlay:async(ds:any[])=>ds.map(d=>{
    if(d._obj==='get')return d._target[0]._id===old.id?rect(0,0,800,900):rect(950,50,1440,1920);
    if(d._obj==='make'&&d._target[0]._ref==='artboardSection'){
      requested=d.artboardRect;return {layerID:add(d.using.name,0,0,1,1).id};
    }
    return {};
  })},core:{executeAsModal:async(fn:any)=>fn({})},
  imaging:{createImageDataFromBuffer:async()=>({dispose(){}}),putPixels:async()=>{}}};
  const frame=node({id:'128:1',name:'fonts-v3-test',type:'frame',paths:undefined,width:1440,height:1920,clipsContent:true,
    transform:[1,0,0,1,-29286,2122],children:[
      node({id:'128:2',name:'图片',type:'image',paths:undefined,asset:'a',width:2,height:2,transform:[1,0,0,1,0,0]}),
      node({id:'128:19',name:'标题',type:'text',paths:undefined,text:{...text(),mode:'point',layout:'auto-width'},transform:[1,0,0,1,832,679]}),
      node({id:'128:34',name:'带字形边界的文字',type:'text',paths:undefined,
        text:{...text(),sourceBounds:{x:-29286+1090,y:2122+431,width:52,height:20}},
        transform:[1,0,0,1,1090,399]}),
    ]});
  const payload=pkg([frame]);payload.assets.a=pixelAsset(new Uint8Array(16).fill(255),2,2,4);
  const issues=await importPackage(host,payload);
  assert.equal(issues.some(i=>i.code==='POSITION_DRIFT'),false);
  assert.deepEqual(requested,{_obj:'classFloatRect',left:900,top:0,right:2340,bottom:1920});
  const board=doc.layers.find((layer:any)=>layer.name===frame.name);
  assert.deepEqual(board.layers.map((layer:any)=>[layer.boundsNoEffects.left,layer.boundsNoEffects.top]),[[950,50],[1812,763.12],[2046,481]]);
  const {layoutDiagnostics}=await import('../src/shared/diagnostics');
  const entries=JSON.parse(layoutDiagnostics()).entries;
  assert.deepEqual(entries.find((entry:any)=>entry.type==='frame').targetBounds,{x:950,y:50,width:1440,height:1920});
});

test('PS export accepts a normal 100% fill opacity in percent or 0–255 form and keeps shape alpha exact',async()=>{
  // A real layer get reports fillOpacity as percentUnit. 100*(255/100) is
  // 254.99999999999997, which used to block every artboard, group, text and pixel layer.
  const textLayer={id:7,name:'标题',kind:'text',opacity:100,visible:true},shapeLayer={id:8,name:'形状',kind:'normal',opacity:100,visible:true};
  const path={pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{closedSubpath:true,points:[[0,0],[100,0],[100,80],[0,80]].map(([horizontal,vertical])=>({anchor:{horizontal,vertical}}))}]}]};
  const copy=async(fillOpacity:any)=>{
    const doc:any={id:1,mode:'RGB',bitsPerChannel:8,width:400,height:300,title:'doc',activeLayers:[textLayer,shapeLayer],layers:[textLayer,shapeLayer]};
    const host:any={app:{documents:[doc],activeDocument:doc},constants:{LayerKind:{NORMAL:'normal'}},
      action:{batchPlay:async(ds:any[])=>ds.map(d=>d._obj!=='get'?{}:d._target[0]._id===7
        ?{boundsNoEffects:{left:0,top:0,right:100,bottom:30},mode:{_value:'normal'},fillOpacity,textKey:{textKey:'AB',textStyleRange:[{from:0,to:2,textStyle:{fontName:'Installed',fontSize:12,fontPostScriptName:'Installed-Regular'}}]}}
        :{boundsNoEffects:{left:0,top:0,right:100,bottom:80},mode:{_value:'normal'},fillOpacity,hasVectorMask:true,adjustment:[{color:{red:255,green:0,blue:0}}],pathContents:path})},
      core:{executeAsModal:async(fn:any)=>fn({})},imaging:{}};
    return exportSelection(host);
  };
  // Photoshop lists layers top first, so the bottom layer is exported first.
  for(const fillOpacity of [{_unit:'percentUnit',_value:100},255,undefined]){
    const p=await copy(fillOpacity);
    assert.deepEqual(p.issues.filter(i=>i.code==='FILL_OPACITY'),[],JSON.stringify(fillOpacity));
    assert.deepEqual(p.nodes.map(n=>n.id),['8','7']);assert.equal((p.nodes[0].fills[0] as {color:{a:number}}).color.a,1);
  }
  const reduced=await copy({_unit:'percentUnit',_value:50});
  assert.deepEqual(reduced.issues.filter(i=>i.code==='FILL_OPACITY').map(i=>i.nodeId),['7']);assert.equal((reduced.nodes[0].fills[0] as {color:{a:number}}).color.a,.5);
});
