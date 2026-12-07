import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSelection, readText, importPackage } from '../src/jsdesign/adapter';
import { node, pkg, text } from './fixtures';
import { pixelAsset } from '../src/shared/pixels';
import { decodePackage, encodePackage, fromBase64, OperationCancelled } from '../src/shared/protocol';
import { apply, rectanglePath } from '../src/shared/geometry';
import { preflightPhotoshop } from '../src/photoshop/adapter';

test('a mixed jsDesign board checks Photoshop clipping before exporting any image',async()=>{
  const transform=(x:number,y:number)=>[[1,0,x],[0,1,y]];
  const bytes=fromBase64(pixelAsset(new Uint8Array([10,20,30,128]),1,1,4).data);
  let exports=0,removed=0;
  const image={id:'photo',type:'RECTANGLE',width:20,height:10,relativeTransform:transform(15,2),fills:[{type:'IMAGE'}],
    clone(){return {async exportAsync(){exports++;return bytes;},remove(){removed++;}};}};
  const fill={type:'SOLID',blendMode:'NOTTHROUGH',color:{r:1,g:0,b:0}};
  const fontName={family:'Example Sans',style:'Regular'};
  const title={id:'title',name:'测试标题',type:'TEXT',width:30,height:10,characters:'价A',relativeTransform:transform(5,30),
    getStyledTextSegments:()=>[{start:0,end:2,fontName,fontSize:12,fills:[fill]}]};
  const nested={id:'nested',type:'FRAME',width:20,height:20,clipsContent:true,relativeTransform:transform(5,5),children:[image]};
  const artboard={id:'board',type:'FRAME',width:100,height:100,absoluteTransform:transform(-500,40),clipsContent:true,children:[nested,title]};
  const host={currentPage:{selection:[artboard],children:[artboard]}};
  await assert.rejects(exportSelection(host),(error:any)=>error.issues?.some((i:any)=>i.code==='NESTED_ARTBOARD'&&i.nodeId===nested.id));
  assert.equal(exports,0);
  nested.clipsContent=false;
  const received=decodePackage(encodePackage(await exportSelection(host)));
  assert.equal(exports,1);assert.equal(removed,1);
  assert.deepEqual(received.nodes[0].children.map(n=>n.type),['frame','text']);
  assert.deepEqual(received.nodes[0].children[0].children[0].transform,[1,0,0,1,15,2]);
  assert.equal(Object.keys(received.assets).length,1);
  assert.ok(preflightPhotoshop(received).some(i=>i.nodeId===nested.id&&i.code==='FRAME_AS_GROUP'&&i.severity==='warning'));
  assert.ok(!preflightPhotoshop(received).some(i=>i.severity==='error'));
});

test('a legacy package with unsupported jsDesign text decoration fails ahead of font service',async()=>{
  const data=text();data.runs[0].style.underline=true;data.runs[0].style.strike=true;
  const host={listAvailableFontsAsync(){assert.fail('Preflight must finish before font discovery');}};
  await assert.rejects(importPackage(host,pkg([node({type:'text',text:data,paths:undefined})])),(error:any)=>error.issues?.some((i:any)=>i.code==='TEXT_DECORATION'));
});

test('a frame renders its PNG fill alone and preserves the editable children, paint and stacking',async()=>{
  const paint={type:'IMAGE',scaleMode:'CROP',imageHash:'original',imageTransform:[[.5,0,.25],[0,1,0]],opacity:.6};
  const child={id:'foreground',type:'RECTANGLE',width:2,height:1,fills:[{type:'SOLID',color:{r:1,g:0,b:0}}]};
  const frame={id:'board',type:'FRAME',width:2,height:1,opacity:.75,fills:[paint],children:[child],
    clone(){assert.fail('Cloning the frame would include its foreground');}};
  const bytes=fromBase64(pixelAsset(new Uint8Array([255,0,0,100,0,0,0,0]),2,1,4).data);
  let renders=0,removed=0,fail=false;
  const host={currentPage:{selection:[frame]},createRectangle(){
    return {size:[] as number[],fills:[] as unknown[],resize(w:number,h:number){this.size=[w,h];},
      async exportAsync(){renders++;assert.deepEqual(this.size,[2,1]);assert.deepEqual(this.fills,[paint]);
        if(fail)throw new Error('render failed');return bytes;},remove(){removed++;}};
  }};
  const p=decodePackage(encodePackage(await exportSelection(host))),[board]=p.nodes;
  const [background,foreground]=board.children;
  assert.equal(board.opacity,.75);assert.equal(background.opacity,1);
  assert.deepEqual(background.transform,[1,0,0,1,0,0]);
  assert.equal(background.type,'image');assert.equal(foreground.id,child.id);
  assert.deepEqual(board.fills,[]);assert.deepEqual(fromBase64(p.assets[background.asset!].data),bytes);
  assert.ok(p.issues.some(i=>i.code==='FRAME_IMAGE_AS_LAYER'&&i.severity==='warning'));
  assert.deepEqual(preflightPhotoshop(p).filter(i=>i.severity==='error'),[]);
  fail=true;await assert.rejects(exportSelection(host),/render failed/);
  assert.equal(renders,2);assert.equal(removed,2);
  assert.deepEqual(frame.children,[child]);assert.deepEqual(frame.fills,[paint]);
  frame.fills.push(paint);
  await assert.rejects(exportSelection(host),(e:any)=>e.issues?.some((i:any)=>i.code==='FRAME_IMAGE_FILL'));
  assert.equal(renders,2);
});

test('rounded frame backgrounds stay editable while actual rounded clipping still blocks',async()=>{
  const fills=[{type:'SOLID',color:{r:1,g:0,b:0},blendMode:'NOTTHROUGH'}];
  const image={id:'image',type:'RECTANGLE',width:20,height:10,fills:[{type:'IMAGE'}],clone(){assert.fail('Blocked copies must not render PNG assets');}};
  const frame={id:'frame',name:'圆角容器',type:'FRAME',width:100,height:80,cornerRadius:12,topLeftRadius:4,clipsContent:false,children:[] as any[],fills};
  const copy=()=>exportSelection({currentPage:{selection:[frame],children:[frame]}});
  const [output]=(await copy()).nodes;
  assert.deepEqual(output.fills,[]);
  assert.deepEqual(output.children[0].paths,rectanglePath(100,80,[4,12,12,12]));
  assert.deepEqual(output.children[0].fills,[{type:'solid',color:{r:1,g:0,b:0,a:1}}]);
  frame.clipsContent=true;
  assert.equal((await copy()).nodes[0].children[0].type,'vector');
  frame.children=[image];
  await assert.rejects(copy(),(error:any)=>error.issues?.some((i:any)=>i.code==='FRAME_CORNERS'&&i.severity==='error'));
});
test('jsDesign text paint alias and exact-range fallback preserve individual text fills',()=>{
  const mixed=Symbol('mixed'),fontName={family:'Example Sans',style:'Regular'};
  const fills=[{type:'SOLID',color:{r:1,g:0,b:0},blendMode:'NOTTHROUGH'}];
  const style={fontName,fontSize:20,fills};
  const source={id:'t',name:'活动时间',characters:'ABC',
    getStyledTextSegments:()=>[{...style,start:0,end:1},{...style,fills:mixed,start:1,end:3}],
    getRangeFills(from:number,to:number){assert.deepEqual([from,to],[1,3]);return [{type:'SOLID',color:{r:0,g:1,b:0},blendMode:'NOTTHROUGH'}];}};
  const issues:any[]=[],text=readText(source,{mixed},issues);
  assert.deepEqual(text.runs.map(r=>[r.from,r.to,r.style.color]),[[0,1,{r:1,g:0,b:0,a:1}],[1,3,{r:0,g:1,b:0,a:1}]]);
  assert.equal(issues.some(i=>i.severity==='error'),false);
  fills[0].blendMode='MULTIPLY';
  fills.push({...fills[0],blendMode:'NORMAL'});
  readText(source,{mixed},issues);
  assert.ok(issues.some(i=>i.code==='PAINT_BLEND'&&i.severity==='error'));
  assert.ok(issues.some(i=>i.code==='TEXT_PAINT'&&i.severity==='error'));
});
test('jsDesign export preserves hidden layers, zero opacity and world transform',async()=>{
  const vector={id:'v',name:'隐藏菱形',type:'VECTOR',width:100,height:80,visible:false,opacity:0,blendMode:'MULTIPLY',relativeTransform:[[1,0,10],[0,1,20]],absoluteTransform:[[0,-1,90],[1,0,40]],fills:[{type:'SOLID',color:{r:1,g:0,b:0}}],strokes:[],effects:[],vectorPaths:[{data:'M50 0L100 40L50 80L0 40Z',windingRule:'NONZERO'}]};
  const p=await exportSelection({currentPage:{selection:[vector]}});
  assert.equal(p.nodes.length,1);assert.equal(p.nodes[0].visible,false);assert.equal(p.nodes[0].opacity,0);assert.deepEqual(p.nodes[0].transform,[0,1,-1,0,90,40]);
});
test('jsDesign copy recovers from an unreadable blend mode on the layer, paint and shadow',async()=>{
  const getter=()=>{throw new Error('in get_blendMode:Value is not a string');};
  const fill={type:'SOLID',color:{r:.2,g:.3,b:.4},get blendMode(){return getter();}};
  const shadow={type:'DROP_SHADOW',color:{r:0,g:0,b:0,a:.2},offset:{x:2,y:3},radius:4,get blendMode(){return getter();}};
  const rect={id:'r',name:'矩形',type:'RECTANGLE',width:20,height:10,fills:[fill],effects:[shadow],get blendMode(){return getter();}};
  const result=await exportSelection({currentPage:{selection:[rect]}});
  assert.equal(result.nodes[0].blendMode,'NORMAL');
  assert.equal(result.nodes[0].effects?.[0].blendMode,'MULTIPLY');
  assert.deepEqual(result.nodes[0].fills,[{type:'solid',color:{r:.2,g:.3,b:.4,a:1}}]);
  assert.equal(result.issues.filter(i=>i.code==='BLEND_MODE_UNREADABLE'&&i.severity==='warning').length,3);
});
test('jsDesign component instances copy their live children with the correct relative position',async()=>{
  const child={id:'I1;2',name:'当前实例的内容',type:'RECTANGLE',width:20,height:10,
    absoluteTransform:[[1,0,105],[0,1,207]],relativeTransform:[[1,0,105],[0,1,207]],fills:[]};
  const instance={id:'1',name:'引用组件',type:'INSTANCE',width:100,height:100,absoluteTransform:[[1,0,100],[0,1,200]],
    get mainComponent(){throw new Error('should not read the component master');},
    detachInstance(){throw new Error('should not modify the source');},
    children:[child]};
  const result=await exportSelection({currentPage:{selection:[instance]}});
  assert.equal(result.nodes[0].type,'group');
  assert.deepEqual(result.nodes[0].children.map(n=>[n.type,n.name,n.transform]),[['vector',child.name,[1,0,0,1,5,7]]]);
  assert.ok(result.issues.some(i=>i.code==='INSTANCE_AS_LAYERS'&&i.severity==='warning'));
});
test('jsDesign text recovers empty segments by exact range or linked paint style and preserves explicitly hidden fills',()=>{
  const red={type:'SOLID',color:{r:1,g:0,b:0}};
  const blue={type:'SOLID',color:{r:0,g:0,b:1}};
  const font={fontName:{family:'Example Sans',style:'Regular'},fontSize:16};
  const segmentFills:(typeof red&{visible?:boolean})[][]=[[],[]];
  const source={id:'text',characters:'AB',fills:[red],
    getStyledTextSegments:()=>segmentFills.map((fills,start)=>({...font,start,end:start+1,fills})),
    getRangeFills:(from:number)=>from===0?[red]:[],
    getRangeFillStyleId:(from:number)=>from===1?'paint-id':'',
  };
  const host={getStyleById(id:string){assert.equal(id,'paint-id');return {type:'PAINT',paints:[blue]};}};
  const issues:any[]=[];
  assert.deepEqual(readText(source,host,issues).runs.map(r=>r.style.color),[{...red.color,a:1},{...blue.color,a:1}]);
  assert.ok(!issues.some(i=>i.severity==='error'));
  segmentFills[0]=[{...red,visible:false}];
  readText(source,host,issues);
  assert.ok(issues.some(i=>i.code==='TEXT_PAINT'));
});
test('jsDesign recovers paint from a temporary nested instance while keeping the live text and its layout',async()=>{
  const font={fontName:{family:'Example Sans',style:'Regular'},fontSize:16};
  const forbidden=()=>assert.fail('Do not detach the source instance');
  const textLayer:any={id:'live-text',name:'date',type:'TEXT',characters:'AB',width:30,height:10,
    absoluteTransform:[[1,0,120],[0,1,125]],getStyledTextSegments:()=>[{...font,start:0,end:2,fills:[]}],getRangeFills:()=>[]};
  const inner:any={id:'live-nested',name:'nested',type:'INSTANCE',children:[textLayer],detachInstance:forbidden};
  const deleted:string[]=[];
  let detachedReads=0,failDetach=false;
  const parent:any={id:'live-instance',type:'INSTANCE',children:[inner],detachInstance:forbidden,clone(){
    return {id:'copy',removed:false,remove(){this.removed=true;deleted.push('copy');},detachInstance(){
      this.removed=true;
      return {remove(){deleted.push('detached');},children:[{id:'copy-nested',name:'nested',type:'INSTANCE',detachInstance(){
        if(failDetach)throw new Error('detaching nested copies failed');
        return {children:[{id:'copy-text',name:'date',type:'TEXT',characters:textLayer.characters,
          getRangeFills(from:number,to:number){assert.deepEqual([from,to],[0,2]);detachedReads++;return [{type:'SOLID',color:{r:.2,g:.4,b:.6}}];}}]};
      }}]};
    }};
  }};
  textLayer.parent=inner;inner.parent=parent;
  const page={selection:[parent],children:[parent]};parent.parent=page;
  const result=await exportSelection({currentPage:page});
  const copied=result.nodes[0].children[0].children[0];
  assert.equal(copied.id,textLayer.id);
  assert.equal(copied.text?.runs[0].style.size,font.fontSize);
  assert.deepEqual(copied.text?.runs[0].style.color,{r:.2,g:.4,b:.6,a:1});
  assert.deepEqual(deleted,['detached']);
  assert.equal(detachedReads,1);
  assert.ok(result.issues.some(i=>i.code==='INSTANCE_TEXT_FILL_RECOVERED'&&i.nodeId===textLayer.id));
  page.selection=[textLayer];
  assert.deepEqual((await exportSelection({currentPage:page})).nodes[0].transform,[1,0,0,1,120,125]);
  assert.deepEqual(deleted,['detached','detached']);
  failDetach=true;
  await assert.rejects(exportSelection({currentPage:page}),(error:any)=>error.issues?.some((i:any)=>i.code==='TEXT_PAINT'&&i.nodeId===textLayer.id));
  assert.deepEqual(deleted,['detached','detached','detached']);
});
test('jsDesign reparameterizes a six-stop linear text gradient and validates malformed stops before rendering images',async()=>{
  const transform=[[.8,.3,-.2],[0,1,0]];
  const positions=[-.2,0,.3,.55,.8,1.2];
  const fills=[{type:'GRADIENT_LINEAR',gradientTransform:transform,gradientStops:positions.map((position,i)=>({position,color:{r:i/5,g:0,b:1-i/5,a:1-i/10}}))}];
  const title={id:'title',name:'梯度标题',type:'TEXT',width:150,height:40,characters:'AB',
    getStyledTextSegments:()=>[{start:0,end:2,fontName:{family:'Example Sans',style:'Regular'},fontSize:20,fills}]};
  const bytes=fromBase64(pixelAsset(new Uint8Array([10,20,30,128]),1,1,4).data);
  let imageExports=0;
  const image={id:'photo',type:'RECTANGLE',width:20,height:10,fills:[{type:'IMAGE'}],
    clone(){return {async exportAsync(){imageExports++;return bytes;},remove(){}};}};
  const frame={id:'board',type:'FRAME',width:300,height:300,children:[title,image]};
  const copy=()=>exportSelection({currentPage:{selection:[frame],children:[frame]}});
  const roundtrip=decodePackage(encodePackage(await copy()));
  const paint=roundtrip.nodes[0].children[0].text?.gradient!;
  assert.deepEqual(paint.stops.map(s=>s.color),fills[0].gradientStops.map(s=>s.color));
  assert.equal(paint.stops[0].position,0);
  assert.equal(paint.stops[5].position,1);
  for(const [i,position] of positions.entries()){
    const y=.25,x=(position-transform[0][1]*y-transform[0][2])/transform[0][0];
    assert.ok(Math.abs(apply(paint.transform,[x,y])[0]-paint.stops[i].position)<1e-12);
  }
  assert.ok(roundtrip.issues.some(i=>i.code==='GRADIENT_AXIS_EXTENDED'&&i.nodeId===title.id));
  fills[0].gradientStops[5].position=NaN;
  await assert.rejects(copy(),(error:any)=>error.issues?.some((i:any)=>i.code==='GRADIENT_STOPS_INVALID'&&i.nodeId===title.id));
  assert.equal(imageExports,1);
});
test('jsDesign mixed text keeps independent fonts and exact character ranges',()=>{
  const mixed=Symbol('mixed');
  const textNode={id:'t',name:'混合标题',characters:'AB',textAlignHorizontal:'RIGHT',textAutoResize:'NONE',getStyledTextSegments:()=>[
    {start:0,end:1,fontName:{family:'A',style:'Regular',postScriptName:'A-Regular'},fontSize:20,fills:[{type:'SOLID',color:{r:1,g:0,b:0}}],letterSpacing:{unit:'PIXELS',value:2},lineHeight:{unit:'PERCENT',value:150}},
    {start:1,end:2,fontName:{family:'B',style:'Bold'},fontSize:30,fills:[{type:'SOLID',color:{r:0,g:0,b:1}}],lineHeight:{unit:'AUTO'}}]};
  const issues:any[]=[],t=readText(textNode,{mixed},issues);
  assert.equal(issues.filter(i=>i.severity==='error').length,0);assert.ok(issues.every(i=>i.code==='TEXT_API_LIMIT'));assert.equal(t.runs[0].style.postScriptName,'A-Regular');assert.equal(t.runs[0].style.tracking,100);assert.equal(t.runs[0].style.leading,30);assert.equal(t.runs[1].style.family,'B');assert.equal(t.align,'right');
});
test('jsDesign import removes every partially-created node on failure',async()=>{
  const created:any[]=[];let index=0;
  const host:any={currentPage:{selection:[],appendChild(n:any){n.parent=this;}},listAvailableFontsAsync:async()=>[],createVector(){const i=++index;const n:any={removed:false,remove(){this.removed=true;},resize(){},set vectorPaths(value:any){if(i===2)throw new Error('模拟矢量创建失败');}};created.push(n);return n;}};
  await assert.rejects(importPackage(host,pkg([node(),node({id:'second'})])),/模拟矢量/);
  assert.equal(created.length,2);assert.ok(created.every(n=>n.removed));assert.deepEqual(host.currentPage.selection,[]);
});
test('image-only import bypasses the font service and creates each shared asset once',async()=>{
  const p=pkg([node({type:'image',asset:'a',paths:undefined}),node({id:'second',type:'image',asset:'a',paths:undefined})]);
  p.assets.a=pixelAsset(new Uint8Array([1,2,3,4]),1,1,4);
  let decoded=0,images=0;const progress:string[]=[],created:any[]=[];
  const host:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync(){throw new Error('Images must not call the font service');},
    loadFontAsync(){throw new Error('Images must not load fonts');},
    base64Decode(data:string){decoded++;return fromBase64(data);},
    createImage(bytes:Uint8Array){assert.equal(bytes[0],137);images++;return {hash:'image-hash'};},
    createRectangle(){const n={resize(){}};created.push(n);return n;}};
  await importPackage(host,p,m=>progress.push(m));
  assert.equal(decoded,1);assert.equal(images,1);assert.equal(created.length,2);
  assert.ok(progress.some(m=>m.includes('2 / 2')));assert.equal(host.currentPage.selection.length,2);
});
test('a stalled font service fails before document mutation instead of waiting forever',async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let created=false;const progress:string[]=[];
  const host:any={listAvailableFontsAsync:()=>new Promise(()=>{}),createText(){created=true;}};
  const result=importPackage(host,pkg([node({type:'text',text:text(),paths:undefined})]),m=>progress.push(m));
  const failure=assert.rejects(result,/字体.*超时/);
  t.mock.timers.tick(20000);await failure;
  assert.equal(created,false);assert.match(progress[0],/读取可用字体/);
});

test('font table names load once with raw-name retry but node assignments use canonical names',async()=>{
  const t=text();for(const r of t.runs)r.style={...r.style,family:'SourceHanSansCN',style:'Medium'};
  const loads:any[]=[],assigned:any[]=[],canonical={family:'SourceHanSansCN',style:'Medium'},raw={family:'SourceHanSansCN_family',style:'SourceHanSansCN-Medium'};
  const host:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync:async()=>[raw],loadFontAsync:async(f:any)=>{loads.push(f);if(f.family===canonical.family)throw new Error('table names required');},
    createText:()=>({resize(){},set fontName(f:any){assigned.push(f);},setRangeFontName(_a:number,_b:number,f:any){assigned.push(f);},setRangeFontSize(){},setRangeFills(){},setRangeLetterSpacing(){},setRangeLineHeight(){},setRangeTextDecoration(){}})};
  await importPackage(host,pkg([node({type:'text',text:t,paths:undefined})]));
  assert.deepEqual(loads,[canonical,raw]);assert.ok(assigned.every(f=>f.family===canonical.family&&f.style===canonical.style));
  loads.length=0;t.runs[0].style.family='Noto Sans SC';
  await assert.rejects(importPackage(host,pkg([node({type:'text',text:t,paths:undefined})])),/无法保持可编辑/);assert.equal(loads.length,0);
});

test('empty vectorPaths falls back to fillGeometry and unreadable nodes never become rectangles',async()=>{
  const vector={id:'v',name:'源菱形',type:'VECTOR',width:20,height:20,vectorPaths:[],fillGeometry:[{data:'M0 0L20 10L0 20Z'}]};
  const host={currentPage:{selection:[vector]}};
  assert.equal((await exportSelection(host)).nodes[0].paths![0].d,vector.fillGeometry[0].data);
  vector.fillGeometry=[];await assert.rejects(exportSelection(host),e=>Array.isArray((e as any).issues)&&(e as any).issues[0].nodeName==='源菱形');
});

test('jsDesign exact font names outrank normalized collisions and all matching raw names remain available',async()=>{
  const t=text(),canonical={family:'SourceHanSansCN',style:'Medium'},raw={family:'SourceHanSansCN_family',style:'SourceHanSansCN-Medium'},other={family:'Source-HanSansCN',style:'Medium'};
  t.runs[0].style={...t.runs[0].style,...canonical};t.runs[1].style={...t.runs[1].style,...other};
  const loaded:any[]=[],assigned:any[]=[];
  const host:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync:async()=>[canonical,raw,{fontName:other}],loadFontAsync:async(f:any)=>{loaded.push(f);if(f.family===canonical.family)throw new Error('raw table name required');},
    createText:()=>({resize(){},set fontName(f:any){assigned.push(f);},setRangeFontName(_a:number,_b:number,f:any){assigned.push(f);},setRangeFontSize(){},setRangeFills(){},setRangeLetterSpacing(){},setRangeLineHeight(){},setRangeTextDecoration(){}})};
  await importPackage(host,pkg([node({type:'text',text:t,paths:undefined})]));
  assert.deepEqual(loaded,[canonical,raw,other]);assert.deepEqual(assigned,[canonical,canonical,other]);
});

test('runtime paragraph API mismatch and omitted newline segments preserve readable text',()=>{
  const style={fontName:{family:'Example Sans',style:'Regular'},fontSize:24,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const source:any={id:'t',name:'title',characters:'AB\r\n',textAutoResize:'WIDTH_AND_HEIGHT',getStyledTextSegments:()=>[{start:0,end:2,...style}]};
  Object.defineProperty(source,'paragraphIndent',{get(){throw new Error('unsupported paragraphIndent');}});
  const issues:any[]=[],data=readText(source,{},issues);
  assert.equal(data.characters,'AB\n');assert.equal(data.runs[data.runs.length-1]?.to,3);assert.equal(data.layout,'auto-width');
  assert.ok(issues.some(i=>i.code==='TEXT_API_LIMIT'));assert.ok(issues.some(i=>i.code==='TEXT_WHITESPACE_STYLE'));assert.ok(!issues.some(i=>i.severity==='error'));
});

test('jsDesign exports visible glyph bounds separately from the editable text box',async()=>{
  const style={fontName:{family:'Example Sans',style:'Regular'},fontSize:24,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const source={id:'t',name:'title',type:'TEXT',characters:'A',width:70,height:80,
    absoluteTransform:[[1,0,-29286],[0,1,2122]],textAutoResize:'WIDTH_AND_HEIGHT',visible:true,opacity:1,
    getStyledTextSegments:()=>[{start:0,end:1,...style}],
    fillGeometry:[{data:'M10 30C10 10 50 10 50 30L50 60H10Z'}],
  };
  const [result]=(await exportSelection({currentPage:{selection:[source]}})).nodes;
  assert.equal(result.type,'text');
  assert.deepEqual([result.width,result.height],[70,80]);
  assert.deepEqual(result.text?.sourceBounds,{x:-29276,y:2137,width:40,height:45});
});

test('range recovery keeps emoji UTF-16 boundaries and refuses unreadable visible gaps',()=>{
  const font={family:'Example Sans',style:'Regular'},source:any={id:'t',name:'title',characters:'A🙂B',textAutoResize:'HEIGHT',
    getRangeFontName:()=>font,getRangeFontSize:(a:number)=>a===3?30:20,getRangeFills:()=>[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const issues:any[]=[],data=readText(source,{},issues);
  assert.deepEqual(data.runs.map(r=>[r.from,r.to]),[[0,1],[1,3],[3,4]]);assert.equal(data.runs[2].style.size,30);assert.equal(data.layout,'auto-height');assert.equal(issues.filter(i=>i.severity==='error').length,0);assert.ok(issues.every(i=>i.code==='TEXT_API_LIMIT'));
  delete source.getRangeFontName;const failed:any[]=[];readText(source,{},failed);assert.ok(failed.some(i=>i.code==='TEXT_RANGE_UNREADABLE'));
});

function textHost(){
  const created:any[]=[];
  const host:any={currentPage:{selection:[],appendChild(n:any){n.parent=this;}},viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync:async()=>[{family:'Example Sans',style:'Regular'},{family:'Example Sans',style:'Bold'}],loadFontAsync:async()=>{},
    createText(){const n:any={width:30,height:15,resizes:0,resize(w:number,h:number){this.resizes++;this.width=w;this.height=h;this.textAutoResize='NONE';},remove(){}};
      for(const method of ['setRangeFontName','setRangeFontSize','setRangeFills','setRangeLetterSpacing','setRangeLineHeight','setRangeTextDecoration'])n[method]=()=>{};
      created.push(n);return n;}};
  return {host,created};
}
test('native resize cannot reset point and auto-height text to a fixed frame',async()=>{
  for(const [layout,expected,resizes] of [['auto-width','WIDTH_AND_HEIGHT',0],['auto-height','HEIGHT',1],['fixed','NONE',1]] as const){
    const {host,created}=textHost(),t={...text(),layout};await importPackage(host,pkg([node({type:'text',text:t,paths:undefined})]));
    assert.equal(created[0].textAutoResize,expected);assert.equal(created[0].resizes,resizes);
  }
});

test('text ink alignment converts world deltas into scaled parent coordinates and diagnostic omits content',async()=>{
  const {host,created}=textHost();host.currentPage.absoluteTransform=[[2,0,100],[0,2,200]];
  const original=host.createText;host.createText=()=>{const n=original();n.absoluteRenderBounds={x:130,y:240,width:30,height:20,secret:'must not be copied'};return n;};
  const t={...text(),layout:'auto-width' as const,sourceBounds:{x:150,y:260,width:50,height:20}};
  await importPackage(host,pkg([node({type:'text',text:t,paths:undefined})]));
  assert.deepEqual(created[0].relativeTransform,[[1,0,25],[0,1,30]]);
  const {layoutDiagnostics}=await import('../src/shared/diagnostics');const report=layoutDiagnostics();assert.ok(!report.includes(t.characters));assert.ok(!report.includes('must not be copied'));
});

test('native grouping rebases children without overwriting the computed group origin',async()=>{
  const {multiply,inverse}=await import('../src/shared/geometry');
  const toArray=(m:number[])=>[[m[0],m[2],m[4]],[m[1],m[3],m[5]]];
  const toMatrix=(m:number[][]):any=>[m[0][0],m[1][0],m[0][1],m[1][1],m[0][2],m[1][2]];
  const make=()=>{const n:any={children:[],relativeTransform:toArray([1,0,0,1,0,0]),resize(){},remove(){this.removed=true;},appendChild(c:any){if(c.parent)c.parent.children=c.parent.children.filter((x:any)=>x!==c);this.children.push(c);c.parent=this;}};
    Object.defineProperty(n,'absoluteTransform',{get(){return toArray(multiply(this.parent?toMatrix(this.parent.absoluteTransform):[1,0,0,1,0,0],toMatrix(this.relativeTransform)));}});return n;};
  const page=make();page.selection=[];let child:any,before:any;
  const host:any={currentPage:page,viewport:{scrollAndZoomIntoView(){}},createFrame:make,createVector:()=>child=make(),group(children:any[],parent:any){
    before=toMatrix(children[0].absoluteTransform);const g=make();parent.appendChild(g);const origin:any=[1,0,0,1,before[4],before[5]];g.relativeTransform=toArray(origin);
    for(const c of children){const world=toMatrix(c.absoluteTransform);g.appendChild(c);c.relativeTransform=toArray(multiply(inverse(origin),world));}return g;}};
  await importPackage(host,pkg([node({id:'group',type:'group',paths:undefined,transform:[0,1,-1,0,200,300],children:[node({id:'child',transform:[1,0,0,1,30,40]})]})]));
  assert.deepEqual(toMatrix(child.absoluteTransform),before);assert.equal(before[4],160);assert.equal(before[5],330);
});

test('paragraphIndent getter with a toast side effect is never probed',()=>{
  let unsupportedToasts=0;const native:any={id:'t',name:'native',characters:'AB',fontName:{family:'Example Sans',style:'Regular'},fontSize:12,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  Object.defineProperty(native,'paragraphIndent',{get(){unsupportedToasts++;return 0;}});
  const issues:any[]=[];const result=readText(native,{},issues);
  assert.equal(unsupportedToasts,0);assert.equal(result.runs[0].to,2);assert.ok(issues.some(i=>i.code==='TEXT_API_LIMIT'));
});

test('malformed native newline segments recover through real range getters without flattening mixed text',()=>{
  const style={fontName:{family:'Example Sans',style:'Regular'},fontSize:12,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const source:any={id:'t',name:'multiline',characters:'AB\nCD',getStyledTextSegments:()=>[{start:0,end:2,...style},{start:1,end:2,characters:'/n',...style},{start:3,end:5,...style,fontSize:20}],
    getRangeFontName:()=>style.fontName,getRangeFontSize:(start:number)=>start<3?12:20,getRangeFills:()=>style.fills};
  const issues:any[]=[],result=readText(source,{},issues);
  assert.equal(issues.filter(i=>i.severity==='error').length,0);assert.deepEqual(result.runs.map(r=>[r.from,r.to,r.style.size]),[[0,2,12],[2,3,12],[3,5,20]]);
});

test('overlapping visible styles remain an error instead of silently keeping the first style',()=>{
  const style={fontName:{family:'Example Sans',style:'Regular'},fontSize:12,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const issues:any[]=[];readText({id:'t',name:'conflict',characters:'AB',getStyledTextSegments:()=>[{start:0,end:2,...style},{start:1,end:2,...style,fontSize:24}]},{},issues);
  assert.ok(issues.some(i=>i.code==='TEXT_RANGE_INVALID'&&i.severity==='error'));
});

test('leading empty paragraphs use their actual range styles instead of zero-length native segments',()=>{
  const style={fontName:{family:'Example Sans',style:'Regular'},fontSize:20,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}]};
  const source:any={id:'t',name:'empty lines',characters:'\n\nA',getStyledTextSegments:()=>[{start:0,end:0,characters:'/n',...style},{start:0,end:1,characters:'/n',...style},{start:2,end:3,...style}],getRangeFontName:()=>style.fontName,getRangeFontSize:(start:number)=>start===0?12:18,getRangeFills:()=>style.fills};
  const issues:any[]=[],result=readText(source,{},issues);assert.equal(issues.filter(i=>i.severity==='error').length,0);
  assert.deepEqual(result.runs.map(r=>[r.from,r.to,r.style.size]),[[0,1,12],[1,2,18],[2,3,20]]);
});

test('jsDesign cancellation removes every partially-created node and restores selection',async()=>{
  const oldNode={id:'old',removed:false},created:any[]=[];let checks=0;
  const host:any={currentPage:{selection:[oldNode],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},
    createVector(){const n:any={removed:false,remove(){this.removed=true;},resize(){},set vectorPaths(value:any){}};created.push(n);return n;}};
  await assert.rejects(importPackage(host,pkg([node({id:'a'}),node({id:'b'})]),()=>{},{shouldCancel:()=>++checks>2}),e=>e instanceof OperationCancelled);
  assert.equal(created.length,1);assert.equal(created[0].removed,true);
  assert.deepEqual(host.currentPage.selection,[oldNode]);
});
test('jsDesign export checks cancellation between root layers',async()=>{
  const page:any={id:'page',children:[]};
  const make=(id:string)=>({id,name:id,parent:page,type:'VECTOR',width:10,height:10,visible:true,opacity:1,blendMode:'NORMAL',relativeTransform:[[1,0,0],[0,1,0]],absoluteTransform:[[1,0,0],[0,1,0]],fills:[],strokes:[],effects:[],vectorPaths:[{data:'M0 0L10 0L10 10Z',windingRule:'NONZERO'}]});
  const first=make('first'),second=make('second');page.selection=[first,second];page.children=[first,second];
  let checks=0;
  await assert.rejects(exportSelection({currentPage:page},()=>{},false,()=>++checks>1),e=>e instanceof OperationCancelled);
  assert.equal(checks,2);
});
test('layout diagnostics carry parent ids, text alignment/box/renderBounds and vector path bounds',async()=>{
  const page:any={id:'page',children:[]};
  const frame:any={id:'frame',name:'group',type:'FRAME',parent:page,width:300,height:300,visible:true,opacity:1,blendMode:'NORMAL',clipsContent:true,fills:[],strokes:[],effects:[],
    relativeTransform:[[1,0,100],[0,1,200]],absoluteTransform:[[1,0,100],[0,1,200]]};
  const textNode:any={id:'text',name:'title',type:'TEXT',parent:frame,width:100,height:40,visible:true,opacity:1,blendMode:'NORMAL',characters:'AB',fontName:{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'},fontSize:20,fills:[{type:'SOLID',color:{r:0,g:0,b:0}}],letterSpacing:{unit:'PIXELS',value:0},lineHeight:{unit:'AUTO'},textDecoration:'NONE',textAlignHorizontal:'CENTER',textAutoResize:'NONE',
    relativeTransform:[[0.5,0,50],[0,0.5,50]],absoluteTransform:[[0.5,0,150],[0,0.5,250]],absoluteRenderBounds:{x:150,y:250,width:50,height:20}};
  const vector:any={id:'vec',name:'line',type:'VECTOR',parent:frame,width:200,height:2,visible:true,opacity:1,blendMode:'NORMAL',fills:[{type:'SOLID',color:{r:1,g:0,b:0}}],strokes:[],effects:[],vectorPaths:[{data:'M0 0L200 0',windingRule:'NONZERO'}],
    relativeTransform:[[1,0,20],[0,1,200]],absoluteTransform:[[1,0,120],[0,1,400]]};
  frame.children=[textNode,vector];page.children=[frame];page.selection=[frame];
  await exportSelection({currentPage:page});
  const {layoutDiagnostics}=await import('../src/shared/diagnostics');
  const report=JSON.parse(layoutDiagnostics());
  const text=report.entries.find((e:any)=>e.type==='text'), vec=report.entries.find((e:any)=>e.type==='vector'), group=report.entries.find((e:any)=>e.type==='frame');
  assert.equal(group.parentId,null);assert.equal(text.parentId,group.nodeId);assert.equal(vec.parentId,group.nodeId);
  assert.match(group.nodeId,/^node-[0-9]+$/);assert.notEqual(text.nodeId,vec.nodeId);
  assert.equal(text.type,'text');assert.equal(text.align,'center');assert.deepEqual(text.textBox,[100,40]);
  assert.deepEqual(text.renderBounds,{x:150,y:250,width:50,height:20});
  assert.deepEqual(text.worldBox,{x:150,y:250,width:50,height:20});
  assert.equal(vec.pathCount,1);assert.equal(vec.anchorCount,2);assert.deepEqual(vec.pathBounds,{left:120,top:400,right:320,bottom:400});
  const raw=JSON.stringify(report);assert.ok(!raw.includes('title')&&!raw.includes('Installed'));
});
