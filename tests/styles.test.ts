import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeGradient } from '../src/photoshop/descriptors';
import { readGradient,readShadows,readColorOverlay,nativeShadows,gradientGeometry } from '../src/photoshop/styles';
import { styleIssues,styleVersion } from '../src/shared/styles';
import { validatePackage,encodePackage,decodePackage } from '../src/shared/protocol';
import { exportSelection as jsExport,importPackage as jsImport } from '../src/jsdesign/adapter';
import { preflightPhotoshop } from '../src/photoshop/adapter';
import { apply } from '../src/shared/geometry';
import type { Paint,Shadow } from '../src/shared/model';
import { node,pkg } from './fixtures';
const gradient=(kind:'linear'|'radial'|'angular'='linear'):Extract<Paint,{type:'gradient'}>=>({type:'gradient',kind,opacity:.8,transform:[1,0,0,.5,0,.25],stops:[{position:0,color:{r:1,g:0,b:0,a:.3}},{position:1,color:{r:0,g:0,b:1,a:1}}]});
const shadow=(type:Shadow['type']='drop-shadow'):Shadow=>({type,color:{r:.2,g:.3,b:.4,a:.5},offset:[12,-8],radius:9,spread:0,blendMode:'MULTIPLY',visible:true});
const near=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
test('gradient geometry roundtrips linear scalar fields and circular radial/angular transforms',()=>{
  for(const kind of ['linear','radial','angular'] as const){
    const p=gradient(kind),native=nativeGradient(p,200,100),back=readGradient(native,200,100);
    assert.equal(back.kind,kind);
    for(const point of [[0,0],[.5,.5],[.2,.8],[1,1]] as [number,number][]){const a=apply(p.transform,point),b=apply(back.transform,point);near(a[0],b[0]);if(kind!=='linear')near(a[1],b[1]);}
    near(back.stops[0].color.a,.24);near(back.stops[1].color.a,.8);
  }
  const shear=gradient();shear.transform=[1,.5,.3,1,-.2,.1];const back=readGradient(nativeGradient(shear,200,100),200,100);
  for(const point of [[0,0],[.3,.7],[1,1]] as [number,number][])near(apply(shear.transform,point)[0],apply(back.transform,point)[0]);
  assert.throws(()=>gradientGeometry({...gradient('radial'),transform:[1,0,0,1,0,0]},200,100),/椭圆/);
});
test('independent alpha stops merge with color stops and reverse without dropping transparency',()=>{
  const d=nativeGradient(gradient(),100,100);d.gradient.transparency=[{location:0,opacity:{_value:0},midpoint:50},{location:1024,opacity:{_value:100},midpoint:50},{location:4096,opacity:{_value:50},midpoint:50}];d.reverse=true;
  const p=readGradient(d,100,100);assert.deepEqual(p.stops.map(s=>s.position),[0,.75,1]);near(p.stops[1].color.r,.75);near(p.stops[1].color.b,.25);near(p.stops[1].color.a,1);
  for(const change of [(d:any)=>d.dither=true,(d:any)=>d.align=false,(d:any)=>d.gradientsInterpolationMethod._value='perceptual',(d:any)=>d.gradient.colors[0].midpoint=25,(d:any)=>d.type._value='diamond']){const d=nativeGradient(gradient(),100,100);change(d);assert.throws(()=>readGradient(d,100,100));}
});
test('a 45 degree PS linear gradient reaches its quarter stops at the sampled pixels on a wide layer',()=>{
  // Native PS 27.11 fill and overlay, 200x80 at 100%: the hard stops at
  // 25%/75% cross the horizontal centre line at x=60/140 (within one pixel).
  const source=gradient();
  source.transform=[1.25,0,-.5,1,.125,0];
  const width=200,height=80,d=nativeGradient(source,width,height);
  near(d.angle._value,45);near(d.scale._value,100);
  const ps={...d,angle:{_value:45},scale:{_value:100},offset:{horizontal:0,vertical:0}};
  const back=readGradient(ps,width,height);
  for(const [x,y,t] of [[60,40,.25],[140,40,.75],[100,0,.75],[100,80,.25]]){
    near(apply(back.transform,[x/width,y/height])[0],t);
  }
});
test('Photoshop preflight keeps rounded and coincident gradient stops editable',()=>{
  const p=gradient();
  const first=p.stops[0].color,last=p.stops[1].color;
  p.stops=[
    {position:1,color:first},
    {position:0,color:last},
    {position:.5,color:first},
    {position:.50001,color:last},
    {position:1,color:last},
  ];
  const issues=preflightPhotoshop(pkg([node({fills:[p]})]));
  assert.equal(issues.some(i=>i.severity==='error'),false);
  assert.ok(issues.some(i=>i.code==='GRADIENT_STOPS_ADJUSTED'&&i.severity==='warning'));
  const native=nativeGradient(p,200,100);
  const locations=[0,2048,2049,4095,4096];
  assert.deepEqual(native.gradient.colors.map((s:any)=>s.location),locations);
  assert.deepEqual(native.gradient.transparency.map((s:any)=>s.location),locations);
  const back=readGradient(native,200,100);
  assert.deepEqual(back.stops.map(s=>s.color.r),[0,1,0,1,0]);
  [0.8,0.24,0.8,0.24,0.8].forEach((alpha,i)=>near(back.stops[i].color.a,alpha));
});
test('multiple native shadows retain all instances; unsupported contour/global-light/glow are blocked',()=>{
  const effects=[shadow(),{...shadow(),offset:[-2,3] as [number,number]},shadow('inner-shadow')],native=nativeShadows(effects),back=readShadows(native);
  assert.equal(native.dropShadowMulti.length,2);assert.equal(back.length,3);for(let i=0;i<3;i++){near(back[i].offset[0],effects[i].offset[0]);near(back[i].offset[1],effects[i].offset[1]);assert.equal(back[i].radius,9);assert.equal(back[i].blendMode,'MULTIPLY');}
  for(const change of [(d:any)=>d.outerGlow={},(d:any)=>d.dropShadowMulti[0].useGlobalAngle=true,(d:any)=>d.dropShadowMulti[0].transferSpec.curve[1].vertical=200,(d:any)=>d.dropShadowMulti[0].noise._value=5]){const d=nativeShadows(effects);change(d);assert.throws(()=>readShadows(d));}
});
test('new effects use v2 so old parsers cannot silently discard them; old v1 remains readable',()=>{
  const n=node({effects:[shadow()]});assert.equal(styleVersion([n]),2);assert.throws(()=>validatePackage(pkg([n])),/v2/);
  const p={...pkg([n]),version:2 as const},back=decodePackage(encodePackage(p));assert.deepEqual(back.nodes[0].effects,n.effects);assert.equal(decodePackage(encodePackage(pkg())).version,1);
  const codes=preflightPhotoshop(p,false).filter(i=>i.severity==='error').map(i=>i.code);assert.ok(codes.includes('STYLE_EXPERIMENTAL'));
  assert.equal(preflightPhotoshop(p).filter(i=>i.severity==='error').length,0);assert.equal(styleIssues([n],true)[0].severity,'warning');assert.equal(styleIssues([n],false)[0].severity,'error');
});

test('PS 2026 absent stroke and color overlay presets coexist with a real gradient and shadow',()=>{
  const absent={enabled:false,present:false,showInDialog:true};
  const overlay={...nativeGradient(gradient(),200,100),enabled:true,present:true};
  const fx={...nativeShadows([shadow()]),gradientFill:overlay,solidFillMulti:[absent],frameFXMulti:[absent],
    innerShadowMulti:[{...absent,useGlobalAngle:true}]};
  assert.equal(readShadows(fx).length,1);
  assert.equal(readColorOverlay(fx),undefined);
  for(const stroke of [{enabled:true,present:true},{enabled:false,present:true},{enabled:false},{}]){
    assert.throws(()=>readShadows({...fx,frameFXMulti:[absent,stroke]}),/frameFXMulti/);
  }
});
test('jsDesign experimental style export/import retains native editable effects with explicit opt-in',async()=>{
  const source:any={id:'v',name:'style',type:'VECTOR',width:100,height:100,relativeTransform:[[1,0,0],[0,1,0]],absoluteTransform:[[1,0,0],[0,1,0]],vectorPaths:[{data:'M0 0L100 0L100 100Z'}],fills:[{type:'GRADIENT_ANGULAR',gradientTransform:[[1,0,0],[0,1,0]],gradientStops:gradient().stops.map(s=>({position:s.position,color:s.color}))}],effects:[{type:'INNER_SHADOW',offset:{x:2,y:3},radius:4,spread:0,color:{r:0,g:0,b:0,a:.3},blendMode:'MULTIPLY',visible:true}]};
  const host={currentPage:{selection:[source]}};await assert.rejects(jsExport(host,undefined,false),/无法保持可编辑/);
  const p=await jsExport(host,undefined,true);assert.equal(p.version,2);assert.equal(p.nodes[0].effects?.length,1);
  let made:any;const target:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},createVector:()=>made={resize(){},remove(){}}};
  await assert.rejects(jsImport(target,p,undefined,{experimentalStyles:false}));assert.equal(target.currentPage.selection.length,0);await jsImport(target,p,undefined,{experimentalStyles:true});
  assert.equal(made.fills[0].type,'GRADIENT_ANGULAR');assert.equal(made.effects[0].type,'INNER_SHADOW');assert.equal(made.effects[0].radius,4);
});

test('Photoshop adapter reads a gradient shape and every shadow before jsDesign native creation',async()=>{
  const {exportSelection}=await import('../src/photoshop/adapter');
  const d={boundsNoEffects:{left:20,top:30,right:220,bottom:130},mode:{_value:'normal'},hasVectorMask:true,
    adjustment:[nativeGradient(gradient(),200,100)],layerEffects:nativeShadows([shadow(),shadow('inner-shadow')]),
    pathContents:{pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{closedSubpath:true,points:[[20,30],[220,30],[220,130],[20,130]].map(([x,y])=>({anchor:{horizontal:x,vertical:y}}))}]}]}};
  const layer={id:7,name:'native gradient',opacity:100,visible:true},doc={id:1,mode:'RGB',bitsPerChannel:8,width:600,height:400,activeLayers:[layer],layers:[layer]};
  const source:any={app:{documents:[doc],activeDocument:doc},core:{executeAsModal:async(fn:any)=>fn({})},action:{batchPlay:async(ds:any[])=>ds.map(a=>a._obj==='get'?d:{})},constants:{}};
  const p=await exportSelection(source,undefined,true);assert.equal(p.version,2);assert.equal(p.nodes[0].fills[0].type,'gradient');assert.equal(p.nodes[0].effects?.length,2);assert.equal(p.issues.filter(i=>i.severity==='error').length,0);
  let made:any;const target:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},createVector:()=>made={resize(){},remove(){}}};
  await jsImport(target,p,undefined,{experimentalStyles:true});assert.equal(made.effects.length,2);assert.equal(made.fills[0].type,'GRADIENT_LINEAR');assert.deepEqual(made.relativeTransform,[[1,0,20],[0,1,30]]);
});

test('standalone Photoshop gradient stays editable in jsDesign, with exact white mask detection',async()=>{
  const {exportSelection}=await import('../src/photoshop/adapter');
  const rect={left:0,top:0,right:30,bottom:20};
  const layer={id:7,name:'gradient fill',kind:'gradientFill',opacity:80,visible:true};
  const doc={id:1,mode:'RGB',bitsPerChannel:8,width:30,height:20,activeLayers:[layer],layers:[layer]};
  const adjustment=nativeGradient(gradient(),30,20);
  const d={boundsNoEffects:rect,adjustment:[adjustment],hasUserMask:true};
  let disposed=0;
  const mask=new Uint8Array(600).fill(255);
  const source:any={app:{documents:[doc],activeDocument:doc},core:{executeAsModal:async(fn:any)=>fn({})},
    action:{batchPlay:async(ds:any[])=>ds.map(a=>a._obj==='get'?d:{})},constants:{LayerKind:{GRADIENTFILL:'gradientFill'}},
    imaging:{async getLayerMask(options:any){assert.deepEqual(options.sourceBounds,rect);return {sourceBounds:rect,imageData:{width:30,height:20,components:1,componentSize:8,
      async getData(){return mask;},dispose(){disposed++;}}};},getPixels(){assert.fail('A supported fill must stay editable');}}};
  const p=decodePackage(encodePackage(await exportSelection(source)));
  assert.ok(p.issues.some(i=>i.code==='WHITE_FILL_MASK'&&i.severity==='warning'));
  assert.equal(p.nodes[0].opacity,.8);
  let made:any;
  await jsImport({currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},createVector:()=>made={resize(){},remove(){}}},p);
  assert.equal(made.fills[0].type,'GRADIENT_LINEAR');
  near(made.fills[0].gradientStops[0].color.a,.24);
  assert.equal(made.fills[0].gradientStops[1].color.a,.8);
  mask[0]=254;
  await assert.rejects(exportSelection(source),(error:any)=>error.issues?.some((i:any)=>i.code==='RASTER_CONFIRM'&&i.severity==='error'));
  assert.equal(disposed,2);
  d.hasUserMask=false;
  assert.equal((await exportSelection(source)).nodes[0].fills[0].type,'gradient');
});

test('a single active 100% normal color overlay can be expressed as an editable color',()=>{
  assert.deepEqual(readColorOverlay({colorOverlay:{enabled:true,color:{red:255,green:0,blue:0},opacity:{_value:100},mode:{_value:'normal'}}}),{r:1,g:0,b:0,a:1});
  assert.deepEqual(readColorOverlay({solidFill:{enabled:true,color:{red:0,green:255,blue:0},opacity:{_value:100},mode:{_value:'normal'}}}),{r:0,g:1,b:0,a:1});
  const active={enabled:true,present:true,color:{red:0,grain:255,blue:0},opacity:{_value:100},mode:{_value:'normal'}};
  assert.deepEqual(readColorOverlay({solidFill:{enabled:false,present:true},solidFillMulti:[{enabled:true,present:false},active,{enabled:false,present:true}]}),{r:0,g:1,b:0,a:1});
  assert.equal(readColorOverlay({masterFXSwitch:false,solidFillMulti:[active]}),undefined);
  assert.throws(()=>readColorOverlay({solidFillMulti:[active,active]}),/多重颜色叠加/);
  assert.equal(readColorOverlay({colorOverlay:{enabled:false,color:{red:255},opacity:{_value:100}}}),undefined);
  assert.throws(()=>readColorOverlay({colorOverlay:{enabled:true,color:{red:255},opacity:{_value:50},mode:{_value:'normal'}}}),/100%/);
  assert.throws(()=>readColorOverlay({colorOverlay:{enabled:true,color:{red:255},opacity:{_value:100},mode:{_value:'multiply'}}}),/正常/);
  assert.throws(()=>readShadows({outerGlow:{}}),/outerGlow/);
});
test('Photoshop export maps an equivalent color overlay on ordinary shapes and text to editable color',async()=>{
  const {exportSelection}=await import('../src/photoshop/adapter');
  const overlay={enabled:true,color:{red:255,green:0,blue:0},opacity:{_value:100},mode:{_value:'normal'}};
  const shapeDescriptor={boundsNoEffects:{left:0,top:0,right:100,bottom:100},mode:{_value:'normal'},hasVectorMask:true,adjustment:[{color:{red:10,green:20,blue:30}}],layerEffects:{solidFillMulti:[{enabled:false,present:true},overlay]},pathContents:{pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{closedSubpath:true,points:[[0,0],[100,0],[100,100],[0,100]].map(([x,y])=>({anchor:{horizontal:x,vertical:y}}))}]}]}};
  const textDescriptor={boundsNoEffects:{left:0,top:0,right:100,bottom:20},mode:{_value:'normal'},layerEffects:{colorOverlay:overlay},textKey:{textKey:'AB',textStyleRange:[{from:0,to:2,textStyle:{fontName:'Installed',fontSize:12,fontPostScriptName:'Installed-Regular',color:{red:10,green:20,blue:30}}}]}};
  const makeHost=(layer:any,descriptor:any)=>{const doc:any={id:1,mode:'RGB',bitsPerChannel:8,width:200,height:200,title:'doc',activeLayers:[layer],layers:[layer]};
    return {app:{documents:[doc],activeDocument:doc,fonts:[{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'}]},constants:{LayerKind:{NORMAL:'pixel'}},
      action:{batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?descriptor:{})},core:{executeAsModal:async(fn:any)=>fn({})},
      imaging:{getPixels:async()=>({sourceBounds:{left:0,top:0},imageData:{width:1,height:1,components:4,getData:async()=>new Uint8Array([0,0,0,255]),dispose(){}}})}};};
  const shapeLayer={id:7,name:'shape',kind:'vector',opacity:100,visible:true,parent:null};
  const shape=await exportSelection(makeHost(shapeLayer,shapeDescriptor),undefined,true);
  assert.deepEqual(shape.nodes[0].fills[0],{type:'solid',color:{r:1,g:0,b:0,a:1}});
  assert.ok(shape.issues.some(i=>i.code==='COLOR_OVERLAY_FILL'&&i.severity==='warning'));
  assert.equal(shape.issues.filter(i=>i.severity==='error').length,0);
  const textLayer={id:8,name:'text',kind:'text',opacity:100,visible:true,parent:null};
  const textResult=await exportSelection(makeHost(textLayer,textDescriptor),undefined,true);
  assert.deepEqual(textResult.nodes[0].text!.runs[0].style.color,{r:1,g:0,b:0,a:1});
  assert.ok(textResult.issues.some(i=>i.code==='COLOR_OVERLAY_FILL'));
  const hiddenFX=await exportSelection(makeHost(textLayer,{...textDescriptor,layerFXVisible:false}),undefined,true);
  assert.deepEqual(hiddenFX.nodes[0].text!.runs[0].style.color,{r:10/255,g:20/255,b:30/255,a:1});
  assert.ok(!hiddenFX.issues.some(i=>i.code==='COLOR_OVERLAY_FILL'));
});

test('whole-layer text gradient travels through the clipboard and both editable host adapters',async()=>{
  const {importPackage:psImport,exportSelection:psExport}=await import('../src/photoshop/adapter');
  const paint=gradient();
  const fill={type:'GRADIENT_LINEAR',gradientTransform:[[1,0,0],[0,.5,.25]],gradientStops:paint.stops,opacity:paint.opacity};
  const transform=[[1,0,0],[0,1,0]],fontName={family:'Installed',style:'Regular',postScriptName:'Installed-Regular'};
  const title={id:'t',type:'TEXT',name:'标题',width:200,height:80,relativeTransform:transform,absoluteTransform:transform,
    fillGeometry:[{data:'M20 10H180V55H20Z'}],
    textAutoResize:'NONE',characters:'AB',getStyledTextSegments:()=>[0,1].map((start)=>({start,end:start+1,fontName,fontSize:24+start,fills:[fill]}))};
  const p=await jsExport({currentPage:{selection:[title]}});
  assert.equal(p.version,3);
  assert.throws(()=>validatePackage({...p,version:2}),/v3/);
  const clipboard=decodePackage(encodePackage(p));
  assert.deepEqual(clipboard.nodes[0].text?.gradient,paint);
  assert.deepEqual(clipboard.nodes[0].text?.sourceBounds,{x:20,y:10,width:160,height:45});

  const boundsNoEffects={left:20,top:10,right:180,bottom:55};
  const layer={id:7,name:'标题',kind:'text',visible:true,opacity:100,parent:null,boundsNoEffects};
  const doc={id:1,mode:'RGB',bitsPerChannel:8,width:600,height:400,layers:[layer],activeLayers:[layer],createTextLayer:async()=>layer};
  const descriptor:any={boundsNoEffects};
  const ps:any={app:{documents:[doc],activeDocument:doc,fonts:[fontName],SolidColor:class{rgb={};}},core:{executeAsModal:async(fn:any)=>fn({})},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>{
      if(d._obj==='get')return descriptor;
      if(d.to?._obj==='textLayer')descriptor.textKey=d.to;
      if(d.to?._obj==='layerEffects')descriptor.layerEffects=d.to;
      if(d.to?.fillOpacity)descriptor.fillOpacity=d.to.fillOpacity;
      return {};
    })},constants:{}};
  await psImport(ps,clipboard);
  assert.equal(descriptor.fillOpacity._value,0);
  assert.equal(descriptor.layerEffects.gradientFill._obj,'gradientFill');
  // The jsDesign gradient runs over the full 200px text box, even though
  // the visible glyphs occupy only 160px in both hosts.
  near(descriptor.layerEffects.gradientFill.scale._value,125);
  // Photoshop may report the same effect in an array.
  descriptor.layerEffects.gradientFillMulti=[descriptor.layerEffects.gradientFill];
  delete descriptor.layerEffects.gradientFill;
  const back=await psExport(ps);
  assert.equal(back.issues.some(i=>i.severity==='error'),false);
  assert.equal(back.nodes[0].text?.characters,'AB');

  let made:any;
  const target:any={currentPage:{selection:[],appendChild(){},absoluteTransform:transform},viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync:async()=>[{fontName}],loadFontAsync:async()=>{},
    createText:()=>made={resize(w:number,h:number){this.width=w;this.height=h;},remove(){},get absoluteTransform(){return this.relativeTransform;},
      absoluteRenderBounds:{x:20,y:10,width:160,height:45},setRangeFontName(){},setRangeFontSize(){},setRangeFills(){},setRangeLetterSpacing(){},setRangeLineHeight(){},setRangeTextDecoration(){}}};
  await jsImport(target,decodePackage(encodePackage(back)));
  assert.equal(made.characters,'AB');
  const fillBack=made.fills[0];
  assert.equal(fillBack.type,'GRADIENT_LINEAR');
  for(const i of [0,1,2])near(fillBack.gradientTransform[0][i],fill.gradientTransform[0][i]);
  near(fillBack.gradientStops[0].color.a*fillBack.opacity,.24);
  near(fillBack.gradientStops[1].color.a*fillBack.opacity,.8);
});

test('mixed text paints and gradients that reveal a Photoshop base fill are blocked explicitly',async()=>{
  const {readGradientOverlay}=await import('../src/photoshop/styles');
  const overlay=nativeGradient(gradient(),200,80);
  assert.throws(()=>readGradientOverlay({gradientFill:overlay},200,80,255),/底色/);
  assert.throws(()=>readGradientOverlay({gradientFillMulti:[overlay,overlay]},200,80,0),/多重/);
  const transform=[[1,0,0],[0,1,0]];
  const fill={type:'GRADIENT_LINEAR',gradientTransform:transform,gradientStops:gradient().stops};
  const title={id:'t',type:'TEXT',name:'标题',width:200,height:80,relativeTransform:transform,absoluteTransform:transform,characters:'AB',
    getStyledTextSegments:()=>[fill,{type:'SOLID',color:{r:1,g:1,b:1}}].map((paint,start)=>({start,end:start+1,fontName:{family:'Installed',style:'Regular'},fontSize:24,fills:[paint]}))};
  await assert.rejects(jsExport({currentPage:{selection:[title]}}),(error:any)=>error.issues?.some((entry:any)=>entry.code==='TEXT_MIXED_GRADIENT'));
});
