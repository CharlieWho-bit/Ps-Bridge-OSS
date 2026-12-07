import type { Asset, BridgeNode, BridgePackage, Color, Gradient, Issue, Matrix, Paint, SourceCompleteness, Stroke, TextData, TextStyle } from '../shared/model';
import { BLACK, IDENTITY, countNodes, issue, walk } from '../shared/model';
import { multiply, inverse, apply, toSubpaths, fromSubpaths, rectanglePath, bounds, type PathPoint } from '../shared/geometry';
import { pixelAsset, addAsset, readAsset, isOpaque } from '../shared/pixels';
import { fontIdentity, fontCatalog, planFonts, FontResolutionRequired, type FontOptions } from '../shared/fonts';
import { rebaseGradient,styleIssues,styleVersion,EXPERIMENTAL_STYLES } from '../shared/styles';
import { activeLayerEffects,fillOpacityOf,readGradient,readGradientOverlay,readShadows,nativeShadows,gradientGeometry,visibleLayerEffects } from './styles';
import { canonicalText, alignFactor, baselineOffsetY } from '../shared/text';
import { resetLayoutDiagnostics, recordLayout, recordStage } from '../shared/diagnostics';
import { assertNoErrors, validatePackage, ConversionError, LIMITS, OperationCancelled, fromBase64, toBase64 } from '../shared/protocol';
import { px, percent, rgb, nativeFill, nativeGradientOverlay, nativeStroke, textDescriptor, textMetrics, textStyleRanges, scaleText, layerProperties, blendFromPs } from './descriptors';
import { appendPhotoshopImportIssues, contentBoxes, planPhotoshopImport } from './preflight';
import { jsDesignImportIssues } from '../jsdesign/preflight';
import { contentFill, pixelMaskActive, planPhotoshopRasterization, rasterTree, type PsRasterLayer } from './raster-plan';
import { renderPhotoshopRasters } from './raster-render';

export interface PsHost { app:any; action:any; core:any; imaging:any; constants:any }
const num=(x:any,f=0):number=>typeof x==='number'?x:typeof x?._value==='number'?x._value:f;
const enumValue=(x:any,f='')=>x?._value??x??f;
const getColor=(c:any):Color=>({r:num(c?.red)/255,g:num(c?.green??c?.grain)/255,b:num(c?.blue)/255,a:1});
const items=(c:any):any[]=>c?Array.from({length:c.length??0},(_,i)=>c[i]):[];
export async function batch(host:PsHost,descriptors:any[]):Promise<any[]> {
  const result=await host.action.batchPlay(descriptors,{synchronousExecution:false});
  const error=result.find((r:any)=>r?._obj==='error');
  if(error){
    throw new Error(error.message||(typeof error.result==='number'? `Photoshop 操作失败（${error.result}）。`:'Photoshop 操作失败。'));
  }
  return result;
}
async function descriptor(host:PsHost,id:number) {return (await batch(host,[{_obj:'get',_target:[{_ref:'layer',_id:id}],_options:{dialogOptions:'dontDisplay'}}]))[0];}
async function selectLayers(host:PsHost,ids:number[]) {
  await batch(host,ids.map((id,index)=>({
    _obj:'select',_target:[{_ref:'layer',_id:id}],makeVisible:false,
    ...(index?{selectionModifier:{_enum:'selectionModifierType',_value:'addToSelection'}}:{}),
  })));
}
// Remember source bridge IDs across a Photoshop editing session so modified
// artboards/layers copied back to jsDesign can be replaced in-place cleanly.
const psBridgeOrigins=new Map<string,{bridgeId?:string;incomplete:boolean}>();
function rememberBridgeOrigin(docId:number,layerId:number,bridgeId:string|undefined,incomplete:boolean){
  if(!bridgeId&&!incomplete)return;
  if(psBridgeOrigins.size>2000){const first=psBridgeOrigins.keys().next().value;if(first!==undefined)psBridgeOrigins.delete(first);}
  psBridgeOrigins.set(`${docId}:${layerId}`,{bridgeId,incomplete});
}
function lookupBridgeId(docId:number,layerId:number):string|undefined {
  return psBridgeOrigins.get(`${docId}:${layerId}`)?.bridgeId;
}
const incompleteTransferIssues = new Set([
  'RASTER_SKIPPED','RASTER_SCOPE_APPROXIMATED','RASTER_CAPTURE_TRUNCATED','RASTER_INACTIVE_ADJUSTMENT',
  'PIXEL_REGION_UNREADABLE','PATH_READ_FAILED','NODE_CREATE_FAILED','IMAGE_PIXELS_UNVERIFIED',
  'POSITION_PARENT_DRIFT','CLIPPING_MASK_APPLY_FAILED','MASK_ROOT_APPROXIMATED','FRAME_CORNERS_APPROXIMATED',
  'PARAGRAPH_STYLE_APPROXIMATED','SOURCE_IMPORT_PARTIAL',
]);
function fontList(host:PsHost):any[]{return items(host.app.fonts);}
// app.fonts can take seconds to enumerate on a real install. Reuse the result
// briefly for repeated pastes into the same host; a font install rarely changes
// during one editing session. The cache is per host object and expires.
const fontCaches=new WeakMap<object,{at:number;fonts:any[]}>();
function cachedFontList(host:PsHost):any[]{
  const now=Date.now(),cached=fontCaches.get(host);
  if(cached&&now-cached.at<5*60_000)return cached.fonts;
  const fonts=fontList(host);fontCaches.set(host,{at:now,fonts});return fonts;
}
export function resolveFonts(nodes:BridgeNode[],fonts:any[],issues:Issue[]):Map<string,string> {
  const plan=planFonts(nodes,fontCatalog(fonts,'photoshop'));issues.push(...plan.issues);
  return new Map([...plan.mapping].map(([key,face])=>[key,face.id]));
}

export function preflightPhotoshop(p:BridgePackage,experimentalStyles=EXPERIMENTAL_STYLES):Issue[] {
  return appendPhotoshopImportIssues(p.issues,planPhotoshopImport(p.nodes,experimentalStyles).issues);
}
export async function importPackage(host:PsHost,pkg:BridgePackage,progress:(message:string)=>void=()=>{},options:FontOptions={}):Promise<Issue[]> {
  resetLayoutDiagnostics('photoshop-import');
  const autoFallback=!!options.autoFallback;
  const preflightStarted=Date.now();
  const p=validatePackage(pkg);
  const {issues:targetIssues,groupFrames}=planPhotoshopImport(p.nodes,options.experimentalStyles??EXPERIMENTAL_STYLES,autoFallback);
  // A source package may already carry STYLE_EXPERIMENTAL for the same node.
  const issues=appendPhotoshopImportIssues(p.issues,targetIssues);
  recordStage('host:preflight',{ms:Date.now()-preflightStarted,errors:issues.filter(i=>i.severity==='error').length,warnings:issues.filter(i=>i.severity==='warning').length});
  assertNoErrors(issues);
  if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
  let hasText=false;walk(p.nodes,n=>{if(n.text?.runs.length)hasText=true;});
  const fontStarted=Date.now(),catalog=options.catalog||fontCatalog(hasText?cachedFontList(host):[],'photoshop'),plan=planFonts(p.nodes,catalog,options.choices,options.preferences);
  recordStage('host:fonts',{available:catalog.length,mapped:plan.mapping.size,unresolved:plan.prompt.requests.length,ms:Date.now()-fontStarted});
  if(plan.prompt.requests.length)throw new FontResolutionRequired(catalog,plan.prompt,plan.issues);
  issues.push(...plan.issues);const fonts=new Map([...plan.mapping].map(([key,face])=>[key,face.id]));
  if(host.app.documents.length&&(!String(host.app.activeDocument.mode).toLowerCase().includes('rgb')||num(host.app.activeDocument.bitsPerChannel,8)!==8))throw new Error('请使用 RGB、8 位的目标 PS 文档。当前版本不自动转换颜色模式。');
  const importStarted=Date.now();let created=0,correctedMoves=0;
  await host.core.executeAsModal(async(context:any)=>{
    let doc=host.app.documents.length?host.app.activeDocument:null,newDoc=false,autoClose=false,suspension:any;
    const history=context.hostControl;
    const previous=doc?items(doc.activeLayers).map(l=>l.id):[];
    const createdLayers:any[]=[];
    try {
      let offset:Matrix=[...IDENTITY];
      if(!doc) {
        const overflowBoxes=p.nodes.flatMap(n=>groupFrames.has(n.id)?[...contentBoxes(n.children,n.transform)]:[]);
        const b=bounds([...p.nodes,...overflowBoxes]);doc=await host.app.createDocument({name:p.nodes[0].name,width:Math.max(1,Math.ceil(b.right-b.left)),height:Math.max(1,Math.ceil(b.bottom-b.top)),resolution:72,mode:'RGBColorMode',fill:'transparent'});
        newDoc=true;offset=[1,0,0,1,-b.left,-b.top];
        if(history?.registerAutoCloseDocument&&history?.unregisterAutoCloseDocument){
          await history.registerAutoCloseDocument(doc.id);
          autoClose=true;
        }
      }
      // Record whether we are pasting into a new document or an existing one,
      // and how many artboards it already has. The two cases take different
      // coordinate/active-layer paths in Photoshop.
      recordStage('host:document',{created:newDoc,layers:items(doc.layers).length,artboards:items(doc.layers).filter((layer:any)=>String(layer?.kind).toLowerCase().includes('artboard')).length});
      if(history?.suspendHistory)suspension=await history.suspendHistory({documentID:doc.id,name:'Ps Bridge · 粘贴可编辑图层'});
      const childLayers=(layer:any):any[]=>Array.from(layer?.layers||[]);
      function* allLayers(list:any[]):Generator<any>{
        for(const layer of list){yield layer;yield* allLayers(childLayers(layer));}
      }
      const knownIds=new Set(Array.from(allLayers(items(doc.layers)),layer=>String(layer.id)));
      if(!newDoc&&p.source==='jsdesign'&&p.nodes.some(n=>n.type==='frame'&&!groupFrames.has(n.id))){
        // jsDesign page coordinates are unrelated to a PS document. Translate
        // the selection together, preserving the spacing between artboards.
        const selection=bounds(p.nodes),topLayers=items(doc.layers);
        const existing=topLayers.length?await batch(host,topLayers.map(layer=>({
          _obj:'get',_target:[{_ref:'layer',_id:layer.id}],_options:{dialogOptions:'dontDisplay'},
        }))):[];
        const rightEdges=existing.flatMap(d=>{const rect=artboardBounds(d);return rect?[rect.x+rect.width]:[];});
        const x=rightEdges.length?Math.max(0,...rightEdges)+100:0;
        offset=[1,0,0,1,x-selection.left,-selection.top];
      }
      const make=(layer:any)=>{if(layer){createdLayers.push(layer);knownIds.add(String(layer.id));created++;}return layer;};
      const layerFromResult=(result:any,name:string)=>{
        const raw=result?.layerID?._value??result?.layerID??result?.ID?._value??result?.ID;
        const isNew=(layer:any)=>layer?.id!=null&&!knownIds.has(String(layer.id));
        const active=items(doc.activeLayers).find(layer=>isNew(layer)&&(raw!=null?String(layer.id)===String(raw):layer.name===name));
        if(active)return active;
        let namedLayer,ambiguous=false;
        for(const layer of allLayers(items(doc.layers))){
          if(!isNew(layer))continue;
          if(raw!=null&&String(layer.id)===String(raw))return layer;
          if(layer.name===name){
            if(namedLayer)ambiguous=true;
            namedLayer=layer;
          }
        }
        return ambiguous?undefined:namedLayer;
      };
      async function properties(layer:any,n:BridgeNode,gradientOverlay?:any) {
        const actions:any[]=[{_obj:'set',_target:[{_ref:'layer',_id:layer.id}],to:layerProperties(n)}];
        if(n.effects?.length||gradientOverlay){
          const effects=nativeShadows(n.effects??[]);
          if(gradientOverlay)effects.gradientFill=gradientOverlay;
          actions.push({_obj:'set',_target:[{_property:'layerEffects'},{_ref:'layer',_id:layer.id}],to:effects});
          if(gradientOverlay)actions.push({_obj:'set',_target:[{_ref:'layer',_id:layer.id}],to:{_obj:'layer',fillOpacity:percent(0)}});
        }
        await batch(host,actions);
        layer.visible=n.visible;
      }
      const pathPrefix=`Ps Bridge ${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;
      let pathNumber=0;
      function addVectorPath(name:string,n:BridgeNode,world:Matrix) {
        const contours=toSubpaths(n.paths!,world);
        const native=contours.map(c=>{
          const sub=new host.app.SubPathInfo();sub.closed=c.closed;
          sub.operation=({add:host.constants.ShapeOperation.SHAPEADD,subtract:host.constants.ShapeOperation.SHAPESUBTRACT,xor:host.constants.ShapeOperation.SHAPEXOR})[c.operation];
          sub.entireSubPath=c.points.map(p=>{
            const point=new host.app.PathPointInfo();
            const [inX,inY]=[p.left[0]-p.anchor[0],p.left[1]-p.anchor[1]];
            const [outX,outY]=[p.right[0]-p.anchor[0],p.right[1]-p.anchor[1]];
            const handleProduct=Math.hypot(inX,inY)*Math.hypot(outX,outY);
            // A smooth point has two opposing, collinear handles. Corners can
            // still have curves, with independent handles on either side.
            const smooth=handleProduct>0&&inX*outX+inY*outY<0
              &&Math.abs(inX*outY-inY*outX)<=handleProduct*1e-6;
            point.kind=smooth?host.constants.PointKind.SMOOTHPOINT:host.constants.PointKind.CORNERPOINT;
            point.anchor=p.anchor;
            // Photoshop 2026 writes these to the opposite vector-mask handles.
            // Keep the bridge and mask reader in SVG incoming/outgoing order.
            point.leftDirection=p.right;
            point.rightDirection=p.left;
            return point;
          });
          return sub;
        });
        return doc.pathItems.add(name,native);
      }
      async function createVector(n:BridgeNode,world:Matrix) {
        const started=Date.now();
        const pathName=`${pathPrefix}-${++pathNumber}`;
        const pathRef={_ref:'path',_name:pathName};
        const noDialog={dialogOptions:'dontDisplay'};
        const removePath=()=>batch(host,[{_obj:'delete',_target:[pathRef],_options:noDialog}]);
        let step='add-path',pathAdded=false;
        try{
          // An active path gives Photoshop a vector boundary during fill creation.
          // Creating the fill first can allocate it over the current canvas.
          await addVectorPath(pathName,n,world);
          pathAdded=true;
          step='select-path';
          await batch(host,[{_obj:'select',_target:[pathRef],_options:noDialog}]);
          step='make-fill';
          const result=await batch(host,[{_obj:'make',_target:[{_ref:'contentLayer'}],using:{_obj:'contentLayer',name:n.name,type:nativeFill(n.fills[0],n.width,n.height),strokeStyle:{...nativeStroke(n.stroke,n.width,n.height),fillEnabled:!!n.fills.length}},_options:{dialogOptions:'dontDisplay'}}]);
          step='identify-fill';
          const layer=make(layerFromResult(result[0],n.name));
          if(!layer)throw new Error(`无法确认“${n.name}”的新矢量图层。`);
          step='check-mask';
          const mask=await descriptor(host,layer.id);
          if(!(mask?.hasVectorMask||mask?.vectorMask||mask?.pathContents)){
            step='attach-mask';
            await batch(host,[{
              _obj:'make',
              _target:[{_ref:'path'},{_ref:'layer',_id:layer.id}],
              at:{_ref:'path',_enum:'path',_value:'vectorMask'},
              using:pathRef,
              _options:noDialog,
            }]);
          }
          step='fill-opacity';
          if(n.fills[0]?.type==='solid'&&n.fills[0].color.a!==1)await batch(host,[{_obj:'set',_target:[{_ref:'layer',_id:layer.id}],to:{_obj:'layer',fillOpacity:percent(n.fills[0].color.a*100)}}]);
          step='remove-temp-path';
          await removePath();
          return layer;
        }catch(error){
          recordStage(`host:vector:${step}`,{width:n.width,height:n.height,created,ms:Date.now()-started});
          if(pathAdded)try{await removePath();}catch{}
          if(error instanceof OperationCancelled||context.isCancelled)throw new OperationCancelled();
          throw new Error(`创建矢量图层“${n.name}”失败：${error instanceof Error?error.message:String(error)}`);
        }
      }
      function layerBounds(layer:any){
        let b;
        try{b=layer.boundsNoEffects;}catch{return;}
        if(!b)return;
        const x=num(b.left,NaN),y=num(b.top,NaN);
        const width=num(b.right,NaN)-x,height=num(b.bottom,NaN)-y;
        if([x,y,width,height].every(Number.isFinite))return {x,y,width,height};
      }
      async function placeLayer(layer:any,parent:any,n:BridgeNode,positioned:boolean,origin?:[number,number],sourceInkWidth?:number,boxVAlign?:{height:number;align:'center'|'bottom'}){
        const currentParent=layer.parent;
        const moved=(currentParent?.id??null)!==(parent?.id??null);
        if(!moved&&!origin&&!boxVAlign)return;
        const before=positioned?layerBounds(layer):undefined;
        if(moved){
          if(parent)await layer.move(parent,host.constants.ElementPlacement.PLACEINSIDE);
          else await layer.move(doc.layers[0],host.constants.ElementPlacement.PLACEBEFORE);
        }
        if(!positioned)return;
        const after=layerBounds(layer);
        if(!before||!after){
          issues.push(issue(n,'POSITION_UNVERIFIED','移动后无法读回图层边界，请核对位置。','warning'));
          return;
        }
        const expected:[number,number]=origin?[...origin]:[before.x,before.y];
        if(boxVAlign){
          expected[0]=moved?before.x:after.x;
          const slack=Math.max(0,boxVAlign.height-after.height);
          expected[1]+=boxVAlign.align==='bottom'?slack:slack*.5;
        }else if(sourceInkWidth!==undefined){
          expected[0]+=(sourceInkWidth-after.width)*alignFactor(n.text?.align??'left');
        }
        const correction:[number,number]=[expected[0]-after.x,expected[1]-after.y];
        if(correction.some(delta=>Math.abs(delta)>.01)){
          await layer.translate(...correction);
          correctedMoves++;
        }
        return {before,after,correction,expected,moved};
      }
      async function createChildren(children:BridgeNode[],containerLayer:any,containerWorld:Matrix,containerNode:BridgeNode,docOffset:Matrix) {
        let clipping=false;
        for(const c of children){
          const childLayer=await create(c,containerLayer,containerWorld,containerNode,docOffset);
          if(c.isMask){
            clipping=!!childLayer;
          }else if(clipping&&childLayer){
            try{
              await batch(host,[
                {_obj:'select',_target:[{_ref:'layer',_id:childLayer.id}],makeVisible:false},
                {_obj:'groupEvent',_target:[{_ref:'layer',_enum:'ordinal',_value:'targetEnum'}],_options:{dialogOptions:'dontDisplay'}},
              ]);
            }catch{
              issues.push(issue(c,'CLIPPING_MASK_APPLY_FAILED','Photoshop 未能对此图层应用剪贴蒙版，请手动建立剪贴关系。','warning'));
            }
          }
        }
      }
      let lastLeafError:unknown;
      async function create(n:BridgeNode,parent:any,parentWorld:Matrix,parentNode?:BridgeNode,documentOffset=offset):Promise<any> {
        if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
        if(context.isCancelled)throw new OperationCancelled();
        const isLeaf=n.type==='vector'||n.type==='text'||n.type==='image';
        const mark=createdLayers.length;
        try{
          return await createInternal(n,parent,parentWorld,parentNode,documentOffset);
        }catch(error){
          if(!autoFallback||!isLeaf||error instanceof OperationCancelled||context.isCancelled)throw error;
          lastLeafError=error;
          const partial=createdLayers.splice(mark);
          for(const orphan of [...partial].reverse())try{await orphan.delete();}catch{}
          issues.push(issue(n,'NODE_CREATE_FAILED',`图层“${n.name}”在 Photoshop 中创建失败（${error instanceof Error?error.message:String(error)}），已跳过以保留其余图层。`,'warning'));
          return undefined;
        }
      }
      async function createInternal(n:BridgeNode,parent:any,parentWorld:Matrix,parentNode?:BridgeNode,documentOffset=offset):Promise<any> {
        if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
        if(context.isCancelled)throw new OperationCancelled();
        progress(`正在创建 ${n.name}`);
        let world=multiply(parentWorld,n.transform),layer:any;
        let targetArtboard:ReturnType<typeof artboardBounds>;
        let origin:[number,number]|undefined;
        let sourceInkWidth:number|undefined;
        let boxVAlign:{height:number;align:'center'|'bottom'}|undefined;
        const container=n.type==='frame'||n.type==='group';
        if(n.type==='frame'&&!groupFrames.has(n.id)) {
          const tl=apply(world,[0,0]),br=apply(world,[n.width,n.height]);
          const placeholder=make(await doc.createPixelLayer({name:'Ps Bridge 画板定位',opacity:0}));
          const artboardResult=await batch(host,[{_obj:'make',_target:[{_ref:'artboardSection'}],using:{_obj:'artboardSection',name:n.name},artboardRect:{_obj:'classFloatRect',top:tl[1],left:tl[0],bottom:br[1],right:br[0]},_options:{dialogOptions:'dontDisplay'}}]);
          // With existing artboards the active layer is not reliably the new
          // artboard. Resolve by make result/name instead of trusting selection.
          layer=make(layerFromResult(artboardResult[0],n.name));
          if(!layer)throw new Error(`无法确认画板“${n.name}”的创建结果，已停止以避免把子层放进旧画板。`);
          await placeholder.delete();
          await placeLayer(layer,parent,n,false);
          const fill=n.fills[0];
          await batch(host,[{_obj:'editArtboardEvent',_target:[{_ref:'layer',_id:layer.id}],artboard:fill?.type==='solid'&&fill.color.a===1?{_obj:'artboard',artboardBackgroundType:4,color:rgb(fill.color)}:{_obj:'artboard',artboardBackgroundType:3},changeBackground:1}]);
          targetArtboard=artboardBounds(await descriptor(host,layer.id));
          if(!targetArtboard||Math.abs(targetArtboard.width-(br[0]-tl[0]))>2||Math.abs(targetArtboard.height-(br[1]-tl[1]))>2){
            throw new Error(`Photoshop 未按预期尺寸创建画板“${n.name}”，已停止以避免图层错位。`);
          }
          const dx=targetArtboard.x-tl[0],dy=targetArtboard.y-tl[1];
          world=[world[0],world[1],world[2],world[3],targetArtboard.x,targetArtboard.y];
          documentOffset=[1,0,0,1,documentOffset[4]+dx,documentOffset[5]+dy];
          if(fill&&(fill.type==='gradient'||fill.color.a!==1)){const bg:BridgeNode={...n,id:n.id+'-background',type:'vector',effects:undefined,children:[],opacity:1,visible:true,blendMode:'NORMAL',transform:[...IDENTITY],paths:rectanglePath(n.width,n.height)};await create(bg,layer,world,n,documentOffset);}
          await createChildren(n.children,layer,world,n,documentOffset);
        } else if(n.type==='group'||n.type==='frame') {
          // Reparent the empty group so a later move cannot shift its descendants.
          layer=make(await doc.createLayerGroup({name:n.name}));
          await placeLayer(layer,parent,n,false);
          if(n.fills.length){const bg:BridgeNode={...n,id:n.id+'-background',type:'vector',effects:undefined,children:[],opacity:1,visible:true,blendMode:'NORMAL',transform:[...IDENTITY],paths:rectanglePath(n.width,n.height)};await create(bg,layer,world,n,documentOffset);}
          await createChildren(n.children,layer,world,n,documentOffset);
          if(!n.children.length&&!n.fills.length)issues.push(issue(n,'EMPTY_GROUP','空编组以透明组保留。','warning'));
        } else if(n.type==='text') {
          const metrics=textMetrics(world);
          if(!metrics.uniform)throw new Error(`文字“${n.name}”的非等比缩放或斜切尚未完成原生映射。`);
          const text=scaleText(n.text!,metrics.sy),style=text.runs[0]?.style;
          const boxW=n.width*metrics.sx,boxH=n.height*metrics.sy;
          const ink=text.sourceBounds;
          let textTransform=metrics.transform;
          // Unified typographic baseline anchor for jsDesign point text:
          // Photoshop point-text transform (tx, ty) is line 1's baseline at the
          // horizontal alignment anchor, completely independent of glyph shape (*, ml, 67, etc.).
          if(p.source==='jsdesign'&&text.mode==='point'&&!(ink&&ink.width>0&&ink.height>0)){
            const anchor=apply(metrics.transform,[boxW*alignFactor(text.align),baselineOffsetY(text,boxH)]);
            textTransform=[metrics.transform[0],metrics.transform[1],metrics.transform[2],metrics.transform[3],anchor[0],anchor[1]];
          }
          const textColor=new host.app.SolidColor();textColor.rgb.red=(style?.color.r??0)*255;textColor.rgb.green=(style?.color.g??0)*255;textColor.rgb.blue=(style?.color.b??0)*255;
          layer=make(await doc.createTextLayer({name:n.name,contents:text.characters,fontName:style?fonts.get(fontIdentity(style)):undefined,fontSize:style?.size??12,textColor,position:{x:textTransform[4],y:textTransform[5]}}));
          try{
            await batch(host,[{_obj:'set',_target:[{_ref:'layer',_id:layer.id}],to:textDescriptor(text,textTransform,boxW,boxH,fonts)}]);
          }catch(textSetError){
            if(!(text.paragraphSpacing||text.paragraphIndent))throw textSetError;
            await batch(host,[{_obj:'set',_target:[{_ref:'layer',_id:layer.id}],to:textDescriptor(text,textTransform,boxW,boxH,fonts,{omitParagraphExtras:true})}]);
            issues.push(issue(n,'PARAGRAPH_STYLE_APPROXIMATED','当前 Photoshop 版本未接受段间距或首行缩进参数，已保留完整可编辑文字内容。','warning'));
          }
          if(p.source==='jsdesign'&&Math.abs(world[1])<1e-6&&Math.abs(world[2])<1e-6&&world[0]>0&&world[3]>0){
            if(ink&&ink.width>0&&ink.height>0){
              origin=[ink.x+documentOffset[4],ink.y+documentOffset[5]];
              sourceInkWidth=ink.width;
            }else if(text.mode==='box'&&(text.vAlign==='center'||text.vAlign==='bottom')){
              origin=[world[4],world[5]];
              boxVAlign={height:boxH,align:text.vAlign};
            }
          }
        } else if(n.type==='vector')layer=await createVector(n,world);
        else {
          const asset=p.assets[n.asset!];
          layer=make(await doc.createPixelLayer({name:n.name}));
          let imageData:any,rgba:Uint8Array|undefined;
          if(asset.mime==='image/jpeg'){
            if(typeof host.imaging?.decodeImageData==='function'){
              imageData=await host.imaging.decodeImageData({buffer:fromBase64(asset.data)});
            }else throw new Error(`图层“${n.name}”为 JPEG 格式，当前 Photoshop 版本不支持直接解码 JPEG 像素。`);
          }else{
            rgba=readAsset(asset);
            imageData=await host.imaging.createImageDataFromBuffer(rgba,{width:asset.width,height:asset.height,components:4,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1'});
          }
          try {await host.imaging.putPixels({documentID:doc.id,layerID:layer.id,imageData,replace:true,targetBounds:{left:0,top:0}});}finally{imageData?.dispose?.();}
          const pixelBounds=layer.boundsNoEffects;
          const hasVisiblePixels=pixelBounds&&num(pixelBounds.right,0)>num(pixelBounds.left,0)&&num(pixelBounds.bottom,0)>num(pixelBounds.top,0);
          if(!pixelBounds||!hasVisiblePixels){
            if(autoFallback){
              const hasSourceContent=asset.mime==='image/jpeg'||rgba?.some((value,index)=>index%4===3&&value!==0);
              issues.push(hasSourceContent
                ?issue(n,'IMAGE_PIXELS_UNVERIFIED','源图片含有可见像素，但 Photoshop 未返回有效像素边界，无法确认图片已完整导入。','warning')
                :issue(n,'EMPTY_IMAGE_ASSET','图片全透明，已保留空图层。','warning'));
            }else if(!pixelBounds){
              throw new Error(`无法读取“${n.name}”的像素边界，已停止以避免图片偏移。`);
            }
          }
          if(hasVisiblePixels){
            const left=num(pixelBounds.left),top=num(pixelBounds.top);
            const angle=Math.atan2(world[1],world[0])*180/Math.PI;
            const scaleX=n.width/asset.width*Math.hypot(world[0],world[1])*100;
            const scaleY=n.height/asset.height*Math.hypot(world[2],world[3])*100;
            if(Math.abs(scaleX-100)>1e-7||Math.abs(scaleY-100)>1e-7)await layer.scale(scaleX,scaleY,host.constants.AnchorPosition.TOPLEFT);
            if(Math.abs(angle)>1e-7)await layer.rotate(angle,host.constants.AnchorPosition.TOPLEFT);
            // TOPLEFT transforms pivot on visible pixels, which can be inset by transparent PNG margins.
            const target=apply(world,[left*n.width/asset.width,top*n.height/asset.height]);
            // For unrotated images place the visible pixels after reparenting:
            // a pre-move position can be affected by Photoshop's canvas origin.
            if(Math.abs(angle)<1e-7)origin=target;
            else await layer.translate(target[0]-left,target[1]-top);
          }
        }
        const placement=container?undefined:await placeLayer(layer,parent,n,true,origin,sourceInkWidth,boxVAlign);
        let gradientOverlay,gradientBounds;
        if(n.text?.gradient){
          const box=layer.boundsNoEffects;
          const x=num(box?.left,NaN),y=num(box?.top,NaN);
          const width=num(box?.right,NaN)-x,height=num(box?.bottom,NaN)-y;
          // jsDesign paint coordinates are relative to the layout box. Its ink
          // bounds are for positioning the glyphs only. A PS export, on the
          // other hand, measures the overlay against the visible glyphs.
          const source=p.source==='photoshop'&&n.text.sourceBounds
            ?{...n.text.sourceBounds,x:n.text.sourceBounds.x+documentOffset[4],y:n.text.sourceBounds.y+documentOffset[5]}
            :{x:world[4],y:world[5],width:n.width,height:n.height};
          const target={x,y,width,height};
          const paint=rebaseGradient(n.text.gradient,source,target);
          gradientOverlay=nativeGradientOverlay(paint,width,height);
          gradientBounds={source,target};
        }
        await properties(layer,n,gradientOverlay);
        const targetBounds=targetArtboard??layerBounds(layer);
        if(parent&&(layer.parent?.id??null)!==parent.id){
          issues.push(issue(n,'POSITION_PARENT_DRIFT','Photoshop 未保留目标层级，请核对该图层是否仍在正确画板或编组内。','warning'));
        }
        const entry:Record<string,unknown>={nodeId:n.id,parentId:parentNode?.id??null,type:n.type,sourceTransform:n.transform,worldTransform:world,sourceSize:[n.width,n.height],visible:n.visible,opacity:n.opacity,...(n.type==='frame'||n.type==='group'?{clipsContent:n.clipsContent}:{}),...(targetBounds?{targetBounds,readback:true}:{readback:false})};
        if(gradientBounds){
          entry.gradientBounds=gradientBounds;
          try{
            const applied=await descriptor(host,layer.id);
            const {width,height}=gradientBounds.target;
            const fillOpacity=fillOpacityOf(applied.fillOpacity);
            const paint=readGradientOverlay(applied.layerEffects,width,height,fillOpacity);
            entry.gradientReadback=paint?gradientGeometry(paint,width,height):false;
          }catch{entry.gradientReadback=false;}
        }
        if(placement){
          if(placement.moved){entry.moveBefore=placement.before;entry.moveAfter=placement.after;}
          entry.correction=placement.correction;entry.expectedOrigin=placement.expected;
          if(!targetBounds||Math.abs(targetBounds.x-placement.expected[0])>1||Math.abs(targetBounds.y-placement.expected[1])>1){
            issues.push(issue(n,'POSITION_DRIFT','图层移动后的实际位置仍有偏差，请核对布局。','warning'));
          }
        }
        if(n.text&&targetBounds&&targetBounds.width>Math.max(n.width*Math.hypot(world[0],world[1])*2,32)){
          entry.tracking=[...new Set(n.text.runs.map(r=>r.style.tracking))];
          const textKey=(await descriptor(host,layer.id))?.textKey;
          if(textKey?.textStyleRange)entry.targetTracking=[...new Set(items(textKey.textStyleRange).map(r=>num(r?.textStyle?.tracking)))];
          issues.push(issue(n,'TEXT_WIDTH_DRIFT','Photoshop 中的文字宽度明显超出源文字框，请核对排版。','warning'));
        }
        if(n.text){entry.textBox=[n.width,n.height];entry.align=n.text.align;entry.layout=n.text.layout;entry.length=n.text.characters.length;entry.runs=n.text.runs.length;entry.fontSizes=[...new Set(n.text.runs.map(r=>r.style.size))];entry.ranges=n.text.runs.map(r=>[r.from,r.to]);if(n.text.sourceBounds)entry.sourceBounds=n.text.sourceBounds;}
        if(n.type==='vector'&&n.paths?.length){
          const contours=toSubpaths(n.paths,world),points=contours.flatMap(c=>c.points);
          entry.pathCount=n.paths.length;entry.contours=contours.length;entry.anchorCount=points.length;
          entry.pathOperations=contours.map(c=>c.operation);
          if(points.length)entry.pathBounds=pointBounds(points);
          entry.pathReadback=false;
          if(!autoFallback){
            try{
              if(doc.activeLayers?.[0]?.id!==layer.id)await selectLayers(host,[layer.id]);
              const [mask]=await batch(host,[{_obj:'get',_target:[{_property:'pathContents'},{_ref:'path',_enum:'path',_value:'vectorMask'}]}]);
              const width=num(doc.width,1),height=num(doc.height,1);
              const components=pathComponents(mask);
              const actual=components.flatMap((c:any)=>(c.subpathListKey??[])
                .flatMap((s:any)=>(s.points??[]).map((point:any)=>readPathPoint(point,width,height))));
              if(actual.length&&actual.every(p=>[...p.anchor,...p.left,...p.right].every(Number.isFinite))){
                entry.pathReadback=true;
                entry.targetAnchorCount=actual.length;
                entry.targetPathBounds=pointBounds(actual);
                entry.targetPathOperations=components.flatMap(c=>(c.subpathListKey??[]).map(()=>enumValue(c.shapeOperation,'add')));
                if(actual.length===points.length){
                  const delta=pathIndexedDelta(points,actual);
                  entry.pathIndexedDelta=delta;
                  if(delta.handle!==undefined&&delta.handle>.25){
                    issues.push(issue(n,'VECTOR_HANDLE_DRIFT','Photoshop 读回的曲线控制柄与源路径有偏差，请核对轮廓。','warning'));
                  }
                }
              }
            }catch{
              // Some hosts do not expose pathContents. Bounds diagnostics still work there.
            }
          }
        }
        recordLayout(entry);
        return layer;
      }
      // Match source stacking: stored children run bottom to top; Photoshop creates at the top.
      const rootIds:number[]=[];
      const importedRoots:{node:BridgeNode;layerId:number;incomplete:boolean}[]=[];
      for(const node of p.nodes){
        const issueStart=issues.length;
        const made=await create(node,null,offset);
        if(made){
          rootIds.push(made.id);
          importedRoots.push({node,layerId:made.id,incomplete:issues.slice(issueStart).some(item=>incompleteTransferIssues.has(item.code))});
        }
      }
      if(!rootIds.length&&lastLeafError)throw lastLeafError;
      if(options.shouldCancel?.()||context.isCancelled)throw new OperationCancelled();
      if(rootIds.length)await selectLayers(host,rootIds);
      if(options.shouldCancel?.()||context.isCancelled)throw new OperationCancelled();
      if(suspension!=null){await history.resumeHistory(suspension,true);suspension=undefined;}
      if(autoClose){await history.unregisterAutoCloseDocument(doc.id);autoClose=false;}
      const incomingIds=new Set<string>();
      walk(p.nodes,node=>incomingIds.add(node.id));
      const omissions=new Set(p.issues.filter(item=>incompleteTransferIssues.has(item.code)).map(item=>item.nodeId));
      // Older source exports can report a skipped node by ID after removing it
      // from the tree. Its board cannot be recovered from that report.
      const unscopedOmission=[...omissions].some(id=>!incomingIds.has(id));
      for(const {node,layerId,incomplete:failure} of importedRoots){
        let incomplete=unscopedOmission||failure;
        walk([node],child=>{
          if(omissions.has(child.id)||child.sourceProvenance?.completeness==='partial'||
             child.type==='frame'&&child.sourceProvenance?.scope==='selection')incomplete=true;
        });
        rememberBridgeOrigin(doc.id,layerId,node.bridgeId,incomplete);
      }
      recordStage('host:create',{ms:Date.now()-importStarted,nodes:created,correction:correctedMoves});
    } catch(error) {
      if(suspension!=null){
        // A native cancellation can reject further calls; leaving the modal
        // callback with the original error rolls suspended history back.
        try{await history.resumeHistory(suspension,false);}catch{}
      }
      else for(const layer of [...createdLayers].reverse())try{await layer.delete();}catch{}
      recordStage('host:rollback',{removed:createdLayers.length});
      if(newDoc&&doc){if(!autoClose)try{await doc.closeWithoutSaving();}catch{}}
      else if(previous.length)try{await selectLayers(host,previous);}catch{}
      throw error;
    }
  },{commandName:'Ps Bridge · 粘贴可编辑图层'});
  return issues;
}

function artboardBounds(d:any){
  const r=d?.artboard?.artboardRect;
  const x=num(r?.left,NaN),y=num(r?.top,NaN),width=num(r?.right,NaN)-x,height=num(r?.bottom,NaN)-y;
  if([x,y,width,height].every(Number.isFinite)&&width>0&&height>0)return {x,y,width,height};
}
function readBounds(d:any) {const r=d.artboard?.artboardRect??d.boundsNoEffects??d.bounds??{};return {left:num(r.left),top:num(r.top),right:num(r.right,1),bottom:num(r.bottom,1)};}

type PixelBounds=ReturnType<typeof readBounds>;
function measuredBounds(raw:any):PixelBounds|undefined{
  const left=num(raw?.left,NaN),top=num(raw?.top,NaN),right=num(raw?.right,NaN),bottom=num(raw?.bottom,NaN);
  if([left,top,right,bottom].every(Number.isFinite)&&right>left&&bottom>top)return {left,top,right,bottom};
}
function sameBounds(a:PixelBounds,b:PixelBounds):boolean{
  return a.left===b.left&&a.top===b.top&&a.right===b.right&&a.bottom===b.bottom;
}
async function hasWhiteFillMask(host:PsHost,documentID:number,layerID:number,b:PixelBounds):Promise<boolean>{
  const width=b.right-b.left,height=b.bottom-b.top;
  if(width*height>LIMITS.pixels||![b.left,b.top,b.right,b.bottom].every(Number.isInteger)||!host.imaging?.getLayerMask)return false;
  let mask:any;
  try{
    mask=await host.imaging.getLayerMask({documentID,layerID,kind:'user',sourceBounds:b});
    const data=mask.imageData,actual=measuredBounds(mask.sourceBounds);
    if(!actual||!sameBounds(actual,b)||
      data.width!==width||data.height!==height||data.components!==1||data.componentSize!==8)return false;
    const pixels=await data.getData({chunky:true});
    return pixels.length===width*height&&pixels.every((value:number)=>value===255);
  }catch{return false;}
  finally{mask?.imageData?.dispose();}
}
export function readTextDescriptor(d:any,node:BridgeNode,document?:{width:number;height:number;resolution:number}):TextData {
  const t=d.textKey??{},rawCharacters=String(t.textKey??''),canonical=canonicalText(rawCharacters),characters=canonical.characters;
  const runs:TextData['runs']=[];let cursor=0;
  for(const {from,to,style:s} of textStyleRanges(t,canonical)) {
    const metric=(v:any,f:number)=>num(v,f)*(v?._unit==='pointsUnit'?(document?.resolution??72)/72:1),size=metric(s.size,12);
    const style:TextStyle={family:s.fontName??'',style:s.fontStyleName??'Regular',postScriptName:s.fontPostScriptName,size,color:getColor(s.color),tracking:num(s.tracking),leading:s.autoLeading===false?metric(s.leading,size*1.2):null,underline:enumValue(s.underline)!=='underlineOff'&&!!s.underline,strike:enumValue(s.strikethrough)!=='strikethroughOff'&&!!s.strikethrough};
    if(from>cursor)runs.push({from:cursor,to:from,style});runs.push({from,to,style});cursor=to;
  }
  const fallback:TextStyle=runs[0]?.style??{family:'',style:'Regular',size:12,color:{...BLACK},tracking:0,leading:null,underline:false,strike:false};
  if(cursor<characters.length)runs.push({from:cursor,to:characters.length,style:fallback});
  const paraStyle=t.paragraphStyleRange?.[0]?.paragraphStyle;
  const align=enumValue(paraStyle?.align,'left');
  const paraMetric=(v:any)=>num(v,0)*(v?._unit==='pointsUnit'?(document?.resolution??72)/72:1);
  const spaceAfter=paraMetric(paraStyle?.spaceAfter);
  const firstLineIndent=paraMetric(paraStyle?.firstLineIndent);
  const mode=enumValue(t.textShape?.[0]?.char,'paint')==='box'?'box':'point';
  if(t.transform){const m=t.transform;node.transform=[num(m.xx,1),num(m.yx),num(m.xy),num(m.yy,1),num(m.tx,node.transform[4]),num(m.ty,node.transform[5])];}
  if(t.textClickPoint&&document){const point=t.textClickPoint,v=(x:any,dimension:number)=>num(x)*(x?._unit==='percentUnit'?dimension/100:1);node.transform[4]=num(t.transform?.tx)+v(point.horizontal,document.width);node.transform[5]=num(t.transform?.ty)+v(point.vertical,document.height);}
  return {characters,runs,align:({left:'left',center:'center',right:'right',justifyAll:'justify'} as const)[align as 'left']??'left',...(spaceAfter>0?{paragraphSpacing:spaceAfter}:{}),...(firstLineIndent!==0?{paragraphIndent:firstLineIndent}:{}),mode,layout:mode==='point'?'auto-width':'fixed'};
}
function pathComponents(d:any):any[]{
  return (d?.pathContents??d?.vectorMask??d)?.pathComponents??[];
}
function readPathPoint(p:any,width:number,height:number,left=0,top=0):PathPoint{
  const v=(value:any,dimension:number,offset:number)=>
    (value?._unit==='percentUnit'?num(value)*dimension/100:num(value))-offset;
  const point=(coords:any):[number,number]=>[v(coords?.horizontal,width,left),v(coords?.vertical,height,top)];
  return {anchor:point(p.anchor),left:point(p.backward??p.anchor),right:point(p.forward??p.anchor)};
}
function pointBounds(points:PathPoint[]){
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const {anchor:[x,y]} of points){
    left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y);
  }
  return {left,top,right,bottom};
}
function pathIndexedDelta(source:PathPoint[],target:PathPoint[]){
  // Native masks may reorder contours. Compare handles only if the anchor order agrees.
  const distance=(a:PathPoint['anchor'],b:PathPoint['anchor'])=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  let anchor=0,handle=0,swappedHandle=0;
  for(let i=0;i<source.length;i++){
    const a=source[i],b=target[i];
    anchor=Math.max(anchor,distance(a.anchor,b.anchor));
    handle=Math.max(handle,distance(a.left,b.left),distance(a.right,b.right));
    swappedHandle=Math.max(swappedHandle,distance(a.left,b.right),distance(a.right,b.left));
  }
  return anchor<=.25?{anchor,handle,swappedHandle}:{anchor};
}
function readPathData(d:any,width:number,height:number,left:number,top:number):{paths:ReturnType<typeof fromSubpaths>;booleanError?:string} {
  const contours:any[]=[];
  for(const component of pathComponents(d)){
    const operation=enumValue(component.shapeOperation,'add');
    if(!['add','subtract','xor'].includes(operation))return {paths:[],booleanError:'此矢量包含尚不能等价转换的布尔路径运算。'};
    for(const s of component.subpathListKey??[]){
      contours.push({closed:s.closedSubpath!==false,operation,points:(s.points??[]).map((p:any)=>readPathPoint(p,width,height,left,top))});
    }
  }
  if(contours.some(s=>s.operation==='xor')&&contours.some(s=>s.operation!=='xor'))return {paths:[],booleanError:'混合异或与其他布尔运算的矢量尚不能等价转换。'};
  return {paths:contours.length?fromSubpaths(contours):[]};
}
export async function exportSelection(
  host:PsHost,progress:(message:string)=>void=()=>{},experimentalStyles=EXPERIMENTAL_STYLES,
  shouldCancel?:()=>boolean,confirmRasterization?:(issues:Issue[])=>Promise<boolean>,
  autoFallback=false,
):Promise<BridgePackage> {
  resetLayoutDiagnostics('photoshop-export');
  const started=Date.now(),timing={descriptor:0,getPixels:0,getData:0,png:0,images:0};
  const doc=host.app.documents.length?host.app.activeDocument:null;
  if(!doc||!doc.activeLayers.length)throw new Error('请先在 PS 中选择画板或图层。');
  if(!String(doc.mode).toLowerCase().includes('rgb')||num(doc.bitsPerChannel,8)!==8)throw new Error('当前仅支持 RGB、8 位文档，不自动转换颜色模式。');
  const selected=items(doc.activeLayers),selectedIds=selected.map(l=>l.id),selectedKey=(ids:number[])=>[...ids].sort((a,b)=>a-b).join(',');
  const assets:Record<string,Asset>={};
  // Do not enumerate app.fonts during export. The text descriptor already
  // carries fontName/fontStyleName/fontPostScriptName; an export-only font scan
  // cost seconds on a real install and was not needed for the package data.
  let assetBytes=0;
  let selectionRestorePending=false,documentRestorePending=false;
  recordStage('host:export-start',{selected:selected.length});
  const runModal=async(context:any,confirmedKey?:string)=>{
    const sourceCanvases:NonNullable<BridgePackage['sourceCanvases']>=[];
    const checkCancel=()=>{if(context?.isCancelled||shouldCancel?.())throw new OperationCancelled();};
    checkCancel();
    if(host.app.activeDocument?.id!==doc.id||selectedKey(items(doc.activeLayers).map(l=>l.id))!==selectedKey(selectedIds))
      throw new Error('Photoshop 的活动文档或所选图层已变化，请重新复制。');
    const descriptors=new Map<number,any>();
    async function readLayer(id:number){
      if(descriptors.has(id))return descriptors.get(id);
      const started=Date.now(),value=await descriptor(host,id);timing.descriptor+=Date.now()-started;descriptors.set(id,value);return value;
    }
    async function sourceCanvas(layer:any):Promise<NonNullable<BridgePackage['sourceCanvases']>[number]>{
      const visited=new Set<number>();
      for(let parent=layer.parent;parent&&parent!==doc&&parent.typename!=='Document';parent=parent.parent){
        if(visited.has(parent.id))throw new Error('无法读取 PS 图层的画板层级。');visited.add(parent.id);
        const d=await readLayer(parent.id);
        if(d.artboard){const b=readBounds(d);const bid=lookupBridgeId(doc.id,parent.id)||(autoFallback?`ps:${doc.id}:${parent.id}`:undefined);return {id:`ps-artboard:${parent.id}`,name:parent.name,left:b.left,top:b.top,width:b.right-b.left,height:b.bottom-b.top,nodeIds:[],...(bid?{bridgeId:bid}:{})};}
      }
      return {id:`ps-document:${doc.id}`,name:doc.title||doc.name||'Photoshop 画布',left:0,top:0,width:num(doc.width),height:num(doc.height),nodeIds:[]};
    }
    async function canvasFor(layer:any,n:BridgeNode){
      if(n.type==='frame')return; // Already contains the native artboard dimensions.
      const canvas=await sourceCanvas(layer);
      if(!(canvas.width>0&&canvas.height>0))throw new Error('无法读取 PS 原画板／画布尺寸，本次未复制。');
      let match=sourceCanvases.find(c=>c.id===canvas.id);
      if(!match){match=canvas;sourceCanvases.push(match);}match.nodeIds.push(n.id);
    }
    const allRoots=doc.layers==null?selected.filter(l=>!selected.some(s=>s.id===l.parent?.id&&s.id!==l.id)):items(doc.layers);
    const selectedIdSet=new Set(selectedIds);
    const containsSelected=(layer:any):boolean=>selectedIdSet.has(layer.id)||items(layer.layers).some(containsSelected);
    // Artboards are isolated compositing boundaries in Photoshop: skip unselected sibling artboards!
    const layerRoots=allRoots.filter(r=>!String(r?.kind??'').toLowerCase().includes('artboard')||containsSelected(r));
    const treeIds:number[]=[];
    function readTree(layers:any[]){
      for(const layer of layers){treeIds.push(layer.id);readTree(items(layer.layers));}
    }
    readTree(layerRoots);
    const treeIdSet=new Set(treeIds);
    if(treeIdSet.size!==treeIds.length||selectedIds.some(id=>!treeIdSet.has(id)))
      throw new Error('无法在原文档图层树中定位当前选区。');
    for(let i=0;i<treeIds.length;i+=64){
      checkCancel();
      const ids=treeIds.slice(i,i+64),readStarted=Date.now();
      const ds=await batch(host,ids.map(id=>({_obj:'get',_target:[{_ref:'layer',_id:id}],_options:{dialogOptions:'dontDisplay'}})));
      if(ds.length!==ids.length)throw new Error('Photoshop 返回的图层描述符不完整。');
      ids.forEach((id,j)=>descriptors.set(id,ds[j]));timing.descriptor+=Date.now()-readStarted;
    }
    let globalAngle:number|undefined;
    const needsGlobalAngle=[...descriptors.values()].some(d=>{
      const fx=visibleLayerEffects(d);
      return !!fx&&activeLayerEffects(fx).some(([,e])=>e?.useGlobalAngle||e?.useGlobalLight);
    });
    if(needsGlobalAngle&&autoFallback){
      try{
        const [docDesc]=await batch(host,[{_obj:'get',_target:[{_property:'globalAngle'},{_ref:'document',_id:doc.id}],_options:{dialogOptions:'dontDisplay'}}]);
        const angle=num(docDesc?.globalAngle??docDesc?.globalLightingAngle,NaN);
        globalAngle=Number.isFinite(angle)?angle:120;
      }catch{globalAngle=120;}
    }
    const plan=await planPhotoshopRasterization(layerRoots,selectedIds,host.constants?.LayerKind,descriptors,async(layer,d)=>{
      const area=measuredBounds(d.boundsNoEffects??d.bounds)??measuredBounds(layer.boundsNoEffects);
      if(!area)return false;
      const canvas=await sourceCanvas(layer);
      const unmasked=measuredBounds(d.boundsNoMask)??{left:canvas.left,top:canvas.top,right:canvas.left+canvas.width,bottom:canvas.top+canvas.height};
      return sameBounds(area,unmasked)&&await hasWhiteFillMask(host,doc.id,layer.id,area);
    },checkCancel,{autoFallback,globalAngle});
    const currentKey=JSON.stringify([doc.activeHistoryState?.id??null,plan.key]);
    if(confirmedKey!==undefined){
      if(currentKey!==confirmedKey)throw new Error('Photoshop 图层或栅格化范围在确认期间已变化，请重新复制。');
      resetLayoutDiagnostics('photoshop-export');
    }

    const issues=plan.report.filter(issue=>issue.code!=='RASTERIZED');
    const rasterNodes=new Map<number,BridgeNode>();
    const emptyPixels=new Set<number>();
    const truncatedRasters=new Set<number>();
    const pixelReads:(()=>Promise<void>)[]=[];
    async function captureNativePixels(n:BridgeNode,layer:any,d:any,b:PixelBounds,parentOrigin:{left:number;top:number}){
      checkCancel();
      let image:any;
      try{
        progress(`正在读取像素：${layer.name}`);
        const pixelsStarted=Date.now();
        const options={documentID:doc.id,layerID:layer.id,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',componentSize:8,applyAlpha:false};
        const emptyRegion=(error:unknown)=>/invalid empty image region/i.test(String(error));
        const hasRegion=b.right>b.left&&b.bottom>b.top;
        try{
          if(hasRegion){
            try{image=await host.imaging.getPixels({...options,sourceBounds:b});}
            catch(error){
              if(!emptyRegion(error))throw error;
              image=await host.imaging.getPixels(options);
            }
          }else image=await host.imaging.getPixels(options);
        }catch(error){
          if(!emptyRegion(error))throw error;
          const r=d.boundsNoEffects??d.bounds;
          const measured=[num(r?.left,NaN),num(r?.top,NaN),num(r?.right,NaN),num(r?.bottom,NaN)].every(Number.isFinite);
          if(!hasRegion&&measured){
            emptyPixels.add(layer.id);
            issues.push(issue(n,'EMPTY_PIXEL_LAYER','此像素图层没有可复制的像素，已跳过。','warning'));
          }else{
            issues.push(issue(n,'PIXEL_REGION_UNREADABLE',autoFallback
              ?'Photoshop 未返回此图层的有效像素，已跳过以保留其余图层。'
              :'Photoshop 没有返回此图层的像素。请确认图层有内容，并检查内容是否位于画板或画布内。',
              autoFallback?'warning':'error'));
          }
          return;
        }
        timing.getPixels+=Date.now()-pixelsStarted;const dataStarted=Date.now();
        const data=image.imageData,bytes=await data.getData({chunky:true});const actual=image.sourceBounds??b;
        checkCancel();
        timing.getData+=Date.now()-dataStarted;const pngStarted=Date.now();
        progress(`正在编码图片：${layer.name}`);
        n.width=data.width;n.height=data.height;n.transform=[1,0,0,1,num(actual.left)-parentOrigin.left,num(actual.top)-parentOrigin.top];
        const rawBytes=new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        let asset:Asset|undefined;
        if(autoFallback&&data.width*data.height>=256*256&&isOpaque(rawBytes,data.components)&&typeof host.imaging?.encodeImageData==='function'){
          try{
            const encoded=await host.imaging.encodeImageData({imageData:data,base64:true,format:'jpeg',quality:92});
            const jpegB64=typeof encoded==='string'?encoded:encoded instanceof Uint8Array?toBase64(encoded):undefined;
            if(jpegB64){
              const hdr=fromBase64(jpegB64.slice(0,8));
              if(hdr.length>=3&&hdr[0]===0xff&&hdr[1]===0xd8&&hdr[2]===0xff){
                asset={mime:'image/jpeg',data:jpegB64,width:data.width,height:data.height};
              }
            }
          }catch{}
        }
        n.asset=addAsset(assets,asset??pixelAsset(rawBytes,data.width,data.height,data.components));
        timing.png+=Date.now()-pngStarted;timing.images++;assetBytes+=assets[n.asset].data.length;
        recordStage('host:image',{width:data.width,height:data.height,pixels:data.width*data.height,bytes:assets[n.asset].data.length,ms:Date.now()-pixelsStarted});
      }finally{image?.imageData?.dispose();}
    }
    async function serialize(entry:PsRasterLayer,parentOrigin={left:0,top:0},isRoot=false,bypassConsumed=false):Promise<BridgeNode|undefined> {
      checkCancel();
      const unit=plan.units.get(entry.layer.id);
      if(unit){
        const bid=isRoot?(lookupBridgeId(doc.id,unit.anchor.layer.id)||(autoFallback?`ps:${doc.id}:${unit.anchor.layer.id}`:undefined)):undefined;
        const raster:BridgeNode={id:String(unit.anchor.layer.id),name:unit.name,type:'image',width:1,height:1,
          transform:[1,0,0,1,-parentOrigin.left,-parentOrigin.top],opacity:1,visible:unit.visible,
          blendMode:unit.blendMode,children:[],fills:[],...(bid?{bridgeId:bid}:{})};
        rasterNodes.set(entry.layer.id,raster);
        return raster;
      }
      if(!bypassConsumed&&(plan.consumed.has(entry.layer.id)||!entry.selected))return;
      const clippedStack=plan.nativeClips.get(entry.layer.id);
      if(clippedStack&&!bypassConsumed){
        const baseDesc=await readLayer(entry.layer.id),baseBox=readBounds(baseDesc);
        const baseNode=await serialize(entry,baseBox,false,true);
        if(!baseNode)return;
        baseNode.isMask=true;
        const children:BridgeNode[]=[baseNode];
        for(const clip of [...clippedStack].reverse()){
          const child=await serialize(clip,baseBox,false,true);
          if(child)children.push(child);
        }
        const bid=isRoot?(lookupBridgeId(doc.id,entry.layer.id)||(autoFallback?`ps:${doc.id}:${entry.layer.id}`:undefined)):undefined;
        const group:BridgeNode={
          id:`${entry.layer.id}-clip-group`,name:entry.layer.name,type:'group',
          width:baseNode.width,height:baseNode.height,transform:[1,0,0,1,baseBox.left-parentOrigin.left,baseBox.top-parentOrigin.top],
          opacity:1,visible:true,blendMode:'NORMAL',children,fills:[],...(bid?{bridgeId:bid}:{}),
        };
        issues.push(issue(group,'MASK_NATIVE','已将形状剪贴蒙版保留为可编辑蒙版组。','warning'));
        return group;
      }
      const layer=entry.layer;
      progress(`正在读取 ${layer.name}`);const d=await readLayer(layer.id),b=readBounds(d),fill=d.adjustment?.[0];
      const layerKind=host.constants?.LayerKind;
      const fillType=contentFill(d,layer,layerKind);
      const vectorMask=entry.shape;
      const standaloneFill=!!fillType&&!vectorMask&&!d.textKey&&!d.artboard;
      const rootBridgeId=isRoot?(lookupBridgeId(doc.id,layer.id)||(autoFallback||entry.artboard?`ps:${doc.id}:${layer.id}`:undefined)):undefined;
      const n:BridgeNode={id:String(layer.id),name:layer.name,type:'vector',width:Math.max(.001,b.right-b.left),height:Math.max(.001,b.bottom-b.top),transform:[1,0,0,1,b.left-parentOrigin.left,b.top-parentOrigin.top],opacity:layer.opacity/100,visible:layer.visible!==false,blendMode:blendFromPs(enumValue(d.mode,'normal')),children:[],fills:[],...(rootBridgeId?{bridgeId:rootBridgeId}:{})};
      const rawBlend=enumValue(d.mode,'normal');
      if(rawBlend!=='normal'&&blendFromPs(rawBlend)==='NORMAL')issues.push(issue(n,autoFallback?'BLEND_APPROXIMATED':'BLEND_UNSUPPORTED',autoFallback?`即时设计没有等价混合模式 ${rawBlend}，已改用正常混合。`:`即时设计没有等价混合模式 ${rawBlend}。`,autoFallback?'warning':'error'));
      const hasUserMask=pixelMaskActive(d);
      const fillOpacity=fillOpacityOf(d.fillOpacity);
      if(fillOpacity!==255&&!d.adjustment?.[0]?.color&&!d.adjustment?.[0]?.gradient)issues.push(issue(n,'FILL_OPACITY','此图层的填充不透明度尚不能与整层不透明度等价转换。'));
      const fx=visibleLayerEffects(d),overlay=entry.colorOverlay;
      try{const effects=readShadows(fx,{globalAngle,tolerant:autoFallback});if(effects.length)n.effects=effects;}catch(e){issues.push(issue(n,'EFFECT_UNSUPPORTED',(e as Error).message));}
      let gradientOverlay:Gradient|undefined;
      try{gradientOverlay=readGradientOverlay(fx,n.width,n.height,fillOpacity,{tolerant:autoFallback});}catch(e){issues.push(issue(n,'GRADIENT_OVERLAY',(e as Error).message));}
      if(gradientOverlay&&!d.textKey)issues.push(issue(n,'GRADIENT_OVERLAY_LAYER','目前仅转换文字图层的渐变叠加。'));
      const dropCode=(code:string)=>{for(let i=issues.length-1;i>=0;i--)if(issues[i].nodeId===n.id&&issues[i].code===code)issues.splice(i,1);};
      if(d.textKey) {
        n.type='text';n.text=readTextDescriptor(d,n,{width:num(doc.width),height:num(doc.height),resolution:num(doc.resolution,72)});
        n.text.sourceBounds={x:b.left,y:b.top,width:Math.max(0,b.right-b.left),height:Math.max(0,b.bottom-b.top)};
        if(gradientOverlay){
          if(n.transform.slice(0,4).some((v,i)=>Math.abs(v-IDENTITY[i])>1e-5)||!(b.right>b.left&&b.bottom>b.top))issues.push(issue(n,'TEXT_GRADIENT_BOUNDS','旋转、缩放或缺少有效边界的文字渐变叠加暂不能转换。'));
          else {n.text.gradient=gradientOverlay;dropCode('FILL_OPACITY');}
        }
        recordLayout({type:'text',sourceBounds:n.text.sourceBounds,transform:n.transform,layout:n.text.layout,length:n.text.characters.length,ranges:n.text.runs.map(r=>[r.from,r.to])});
        if(d.textKey.transform||d.textKey.textClickPoint){n.transform[4]-=parentOrigin.left;n.transform[5]-=parentOrigin.top;}
        const box=d.textKey.textShape?.[0]?.bounds;
        if(n.text.mode==='box'&&box){n.width=Math.max(.001,num(box.right)-num(box.left));n.height=Math.max(.001,num(box.bottom)-num(box.top));}
        const paras=d.textKey.paragraphStyleRange??[];
        if(new Set(paras.map((r:any)=>enumValue(r.paragraphStyle?.align,'left'))).size>1)issues.push(issue(n,'MIXED_PARAGRAPHS','不同段落的对齐方式暂不能完整对应。'));
        if(d.textKey.warp&&enumValue(d.textKey.warp.warpStyle,'warpNone')!=='warpNone')issues.push(issue(n,'WARP_TEXT','变形文字尚不能原生转换。'));
        if(enumValue(d.textKey.orientation,'horizontal')!=='horizontal')issues.push(issue(n,'VERTICAL_TEXT','竖排文字尚不能原生转换。'));
        if(overlay){n.text.runs=n.text.runs.map(r=>({...r,style:{...r.style,color:overlay}}));issues.push(issue(n,'COLOR_OVERLAY_FILL','已将 100% 正常混合的颜色叠加转换为可编辑文字颜色。','warning'));}
      } else if(!standaloneFill&&(d.artboard||layer.layers)) {
        n.type=d.artboard?'frame':'group';n.clipsContent=!!d.artboard;
        if(d.artboard){const ab=d.artboard;if(num(ab.artboardBackgroundType,3)!==3)n.fills=[{type:'solid',color:getColor(ab.color??ab.artboardBackgroundColor??{red:255,green:255,blue:255})}];}
        for(const child of [...entry.children].reverse()){
          const content=await serialize(child,b);
          if(content)n.children.push(content);
        }
      } else if(standaloneFill) {
        const area=measuredBounds(d.boundsNoEffects??d.bounds)??measuredBounds(layer.boundsNoEffects);
        if(!area){issues.push(issue(n,'FILL_BOUNDS','无法读取 PS 独立填充层的有效边界。'));return n;}
        if(hasUserMask){
          issues.push(issue(n,'WHITE_FILL_MASK','填充层的纯白蒙版对当前外观无影响，已保留独立的可编辑填充。','warning'));
        }
        n.width=area.right-area.left;n.height=area.bottom-area.top;
        n.transform=[1,0,0,1,area.left-parentOrigin.left,area.top-parentOrigin.top];
        n.paths=rectanglePath(n.width,n.height);
        if(fillType==='solid'&&[fill?.color?.red,fill?.color?.green??fill?.color?.grain,fill?.color?.blue].every(v=>Number.isFinite(num(v,NaN)))){
          n.fills=[{type:'solid',color:{...getColor(fill.color),a:fillOpacity/255}}];
        }else if(fillType==='gradient'&&fill?.gradient){
          try{n.fills=[readGradient(fill,n.width,n.height,fillOpacity/255,{tolerant:autoFallback})];}catch(e){issues.push(issue(n,'GRADIENT_UNSUPPORTED',(e as Error).message));}
        }else issues.push(issue(n,'FILL_UNSUPPORTED','无法读取此独立填充的颜色或渐变参数。'));
      } else if(vectorMask) {
        let result:ReturnType<typeof readPathData>={paths:[]};
        const readPath=(descriptor:any)=>readPathData(descriptor,num(doc.width,1),num(doc.height,1),b.left,b.top);
        try{result=readPath(d);}catch{checkCancel();}
        if(!result.paths.length&&!result.booleanError){
          const target=[{_property:'pathContents'},{_ref:'path',_enum:'path',_value:'vectorMask'}];
          try{
            const [pd]=await batch(host,[{_obj:'get',_target:[...target,{_ref:'layer',_id:layer.id}]}]);
            result=readPath(pd);
          }catch{checkCancel();}
          if(!result.paths.length&&!result.booleanError){
            try{
              selectionRestorePending=true;
              await selectLayers(host,[layer.id]);
              const [pd]=await batch(host,[{_obj:'get',_target:target}]);
              result=readPath(pd);
            }catch{checkCancel();}
          }
        }
        n.paths=result.paths.length?result.paths:rectanglePath(n.width,n.height);
        if(result.booleanError)issues.push(issue(n,'PATH_BOOLEAN',result.booleanError));
        else if(!result.paths.length)issues.push(issue(n,'PATH_READ_FAILED',autoFallback
          ?'无法读取此矢量的真实路径，已使用其外框矩形代替以保留其余图层，请核对形状。'
          :'无法读取此矢量的真实路径，已阻止复制，避免用外框代替。',
          autoFallback?'warning':'error'));
        if(overlay){n.fills=[{type:'solid',color:overlay}];issues.push(issue(n,'COLOR_OVERLAY_FILL','已将 100% 正常混合的颜色叠加转换为可编辑形状填充。','warning'));}
        else if(fill?.color)n.fills=[{type:'solid',color:{...getColor(fill.color),a:fillOpacity/255}}];
        else if(fill?.gradient){try{n.fills=[readGradient(fill,n.width,n.height,fillOpacity/255,{tolerant:autoFallback})];}catch(e){issues.push(issue(n,'GRADIENT_UNSUPPORTED',(e as Error).message));}}
        else if(d.strokeStyle?.fillEnabled!==false)issues.push(issue(n,'FILL_UNSUPPORTED','此形状使用的填充尚未完成等价读取。'));
        const s=d.strokeStyle;
        if(s?.strokeEnabled) {
          if(!s.strokeStyleContent?.color&&!s.strokeStyleContent?.gradient)issues.push(issue(n,'STROKE_UNSUPPORTED','此描边不是已支持的纯色描边。'));
          else {let paint:Paint|undefined;try{paint=s.strokeStyleContent.color?{type:'solid',color:{...getColor(s.strokeStyleContent.color),a:num(s.strokeStyleOpacity,100)/100}}:readGradient(s.strokeStyleContent,n.width,n.height,num(s.strokeStyleOpacity,100)/100,{tolerant:autoFallback});}catch(e){issues.push(issue(n,'GRADIENT_STROKE_UNSUPPORTED',(e as Error).message));}
          if(paint)n.stroke={paint,width:num(s.strokeStyleLineWidth,1),align:({strokeStyleAlignInside:'inside',strokeStyleAlignOutside:'outside',strokeStyleAlignCenter:'center'} as const)[enumValue(s.strokeStyleLineAlignment) as 'strokeStyleAlignInside']??'center',cap:({strokeStyleButtCap:'butt',strokeStyleRoundCap:'round',strokeStyleSquareCap:'square'} as const)[enumValue(s.strokeStyleLineCapType) as 'strokeStyleButtCap']??'butt',join:({strokeStyleMiterJoin:'miter',strokeStyleRoundJoin:'round',strokeStyleBevelJoin:'bevel'} as const)[enumValue(s.strokeStyleLineJoinType) as 'strokeStyleMiterJoin']??'miter',dash:(s.strokeStyleLineDashSet??[]).map((v:any)=>num(v)*num(s.strokeStyleLineWidth,1))};}
        }
      } else if((layerKind?.NORMAL!=null&&layer.kind===layerKind.NORMAL)||String(layer.kind).toLowerCase().includes('pixel')) {
        n.type='image';if(n.effects?.length)issues.push(issue(n,'IMAGE_EFFECT_UNVERIFIED','带效果像素层的读取尚未验证，暂不转换以避免阴影重复。'));
        pixelReads.push(()=>captureNativePixels(n,layer,d,b,parentOrigin));
      } else {n.paths=rectanglePath(n.width,n.height);issues.push(issue(n,'LAYER_UNSUPPORTED',`此 PS 图层类型（${String(layer.kind)}）尚不能原生转换。`));}
      return n;
    }
    function* exportRoots(entries:PsRasterLayer[]):Generator<PsRasterLayer>{
      for(const entry of [...entries].reverse()){
        if(plan.units.has(entry.layer.id))yield entry;
        else if(!plan.consumed.has(entry.layer.id)){
          if(entry.selected)yield entry;
          else yield* exportRoots(entry.children);
        }
      }
    }
    try{
      const nodes:BridgeNode[]=[];
      const originalRoots=new Map<string,PsRasterLayer>();
      for(const root of exportRoots(plan.tree)){
        const node=await serialize(root,{left:0,top:0},true);
        if(node){nodes.push(node);originalRoots.set(node.id,root);await canvasFor(root.layer,node);}
      }
      checkCancel();
      issues.push(...styleIssues(nodes,experimentalStyles),...jsDesignImportIssues(nodes,autoFallback));
      recordStage('host:export-preflight',{nodes:countNodes(nodes),errors:issues.filter(item=>item.severity==='error').length,
        images:plan.units.size+pixelReads.length,requests:confirmedKey===undefined?plan.confirmation.length:0});
      if(plan.units.size||pixelReads.length)assertNoErrors(issues);
      if(confirmedKey===undefined&&plan.confirmation.length)return {confirmation:plan.confirmation,key:currentKey};

      // Resolve native pixels before opening a temporary document. The native
      // layer preflight above only uses structure and descriptor-based rules.
      for(const read of pixelReads)await read();
      checkCancel();
      if(pixelReads.length)assertNoErrors(issues);
      let pixelStart=Date.now();
      const failedRasters=new Set<number>();
      await renderPhotoshopRasters(host,doc,plan.tree,[...plan.units.values()],context,actions=>batch(host,actions),checkCancel,unit=>{
        progress(`正在从临时文档合成 ${unit.name}`);pixelStart=Date.now();
      },(unit,{width,height,bounds,bytes,components,clippedByDocument})=>{
        checkCancel();
        timing.getPixels+=Date.now()-pixelStart;
        const pngStarted=Date.now();
        progress(`正在编码透明 PNG：${unit.name}`);
        const asset=addAsset(assets,pixelAsset(bytes,width,height,components));
        timing.png+=Date.now()-pngStarted;timing.images++;assetBytes+=assets[asset].data.length;
        recordStage('host:image',{width,height,pixels:width*height,bytes:assets[asset].data.length,ms:Date.now()-pixelStart});
        const node=rasterNodes.get(unit.anchor.layer.id)!;
        node.width=width;node.height=height;
        node.transform[4]+=bounds.left;node.transform[5]+=bounds.top;
        node.asset=asset;
        if(clippedByDocument){
          truncatedRasters.add(unit.anchor.layer.id);
          issues.push(issue(node,'RASTER_CAPTURE_TRUNCATED','部分画板内容位于 Photoshop 可合成范围之外，本次只复制了可读取的区域。','warning'));
        }
      },autoFallback?(unit,unitError)=>{
        failedRasters.add(unit.anchor.layer.id);
        issues.push(issue({id:String(unit.anchor.layer.id),name:unit.name},'RASTER_SKIPPED',`临时文档合成失败（${unitError instanceof Error?unitError.message:String(unitError)}），已跳过此图层以保留其余内容。`,'warning'));
      }:undefined);
      checkCancel();
      function removeEmptyPixels(children:BridgeNode[]):BridgeNode[]{
        return children.filter(node=>node.type!=='image'||node.asset).map(node=>{
          node.children=removeEmptyPixels(node.children);return node;
        });
      }
      const copied=removeEmptyPixels(nodes),rootIds=new Set(copied.map(n=>n.id));
      for(const canvas of sourceCanvases)canvas.nodeIds=canvas.nodeIds.filter(id=>rootIds.has(id));
      issues.push(...plan.report.filter(item=>item.code==='RASTERIZED'&&!failedRasters.has(Number(item.nodeId))));

      // Count source layers, not serialized nodes. A successfully rendered
      // unit represents its entire planned subtree in one image.
      const delivered=new Set(emptyPixels);
      const incomplete=new Set(plan.omitted);
      for(const item of issues)if(item.severity==='error'||incompleteTransferIssues.has(item.code))incomplete.add(Number(item.nodeId));
      walk(copied,node=>{
        const id=Number(node.id),unit=plan.units.get(id);
        if(!unit||rasterNodes.get(id)!==node){if(Number.isFinite(id))delivered.add(id);return;}
        for(const member of rasterTree(unit.members)){
          delivered.add(member.layer.id);
          if(truncatedRasters.has(id))incomplete.add(member.layer.id);
        }
      });
      function completeness(entry:PsRasterLayer):SourceCompleteness{
        const id=entry.layer.id;
        const unit=plan.units.get(id),clips=plan.nativeClips.get(id);
        const scope=unit?.members??(clips?[entry,...clips]:[entry]);
        let unknown=false;
        for(const member of rasterTree(scope)){
          if(incomplete.has(member.layer.id)||!delivered.has(member.layer.id))return 'partial';
          if(member.artboard&&(member.layer.layers==null||!artboardBounds(member.d)))unknown=true;
        }
        return unknown?'unknown':'complete';
      }
      for(const node of copied){
        const original=originalRoots.get(node.id)!;
        const wholeBoard=node.type==='frame'&&original.artboard&&selectedIdSet.has(original.layer.id);
        let coverage=completeness(original);
        if(psBridgeOrigins.get(`${doc.id}:${original.layer.id}`)?.incomplete){
          coverage='partial';
          issues.push(issue(node,'SOURCE_IMPORT_PARTIAL','此图层最初从对端导入时已有内容未能完整传入，回贴时应保留原稿。','warning'));
        }
        node.sourceProvenance={scope:wholeBoard?'whole-artboard':'selection',completeness:coverage};
      }
      const canvasById=new Map(sourceCanvases.map(canvas=>[canvas.id,canvas]));
      for(const entry of rasterTree(plan.tree)){
        if(!entry.selected||entry.parent?.selected||entry.artboard||completeness(entry)!=='partial')continue;
        // A completely skipped root never reached canvasFor. Attribute that
        // omission to its original canvas so surviving siblings cannot turn
        // an incomplete selection into a complete wrapped frame.
        const canvas=canvasById.get((await sourceCanvas(entry.layer)).id);
        if(canvas)canvas.completeness='partial';
      }
      return {nodes:copied,issues,sourceCanvases:sourceCanvases.filter(canvas=>canvas.nodeIds.length>0)};
    }finally{
      if(plan.units.size&&host.app.activeDocument?.id!==doc.id)documentRestorePending=true;
      if(host.app.activeDocument?.id===doc.id&&selectedKey(items(doc.activeLayers).map(l=>l.id))!==selectedKey(selectedIds))
        selectionRestorePending=true;
      if(selectionRestorePending&&!context?.isCancelled&&host.app.activeDocument?.id===doc.id){
        await selectLayers(host,selectedIds);selectionRestorePending=false;
      }
    }
  };
  async function modal(confirmedKey?:string):Promise<Awaited<ReturnType<typeof runModal>>>{
    let originalError:unknown,failed=false;
    try{
      return await host.core.executeAsModal(async(context:any)=>{
        try{return await runModal(context,confirmedKey);}
        catch(error){failed=true;originalError=context?.isCancelled?new OperationCancelled():error;throw error;}
      },{commandName:'Ps Bridge · 读取选中图层'});
    }catch(error){
      // Photoshop can replace errors crossing the modal boundary with plain
      // Errors, which would discard the conversion report and cancel state.
      throw failed?originalError:error;
    }
  }
  let result;
  try{
    result=await modal();
    if(result.confirmation){
      if(!confirmRasterization)throw new ConversionError(result.confirmation.map(entry=>({...entry,severity:'error'})));
      if(shouldCancel?.()||!await confirmRasterization(result.confirmation)||shouldCancel?.())throw new OperationCancelled();
      result=await modal(result.key);
    }
    if(shouldCancel?.())throw new OperationCancelled();
  }finally{
    const documentChanged=documentRestorePending&&host.app.activeDocument?.id!==doc.id;
    const selectionChanged=documentRestorePending&&selectedKey(items(doc.activeLayers).map(l=>l.id))!==selectedKey(selectedIds);
    if(documentChanged||selectionChanged||selectionRestorePending)await host.core.executeAsModal(async()=>{
      if(host.app.activeDocument?.id!==doc.id)
        await batch(host,[{_obj:'select',_target:[{_ref:'document',_id:doc.id}]}]);
      if(selectionChanged||selectionRestorePending)await selectLayers(host,selectedIds);
    },{commandName:'Ps Bridge · 恢复图层选择'});
  }
  if(result.confirmation)throw new Error('Photoshop 尚未完成栅格化范围确认。');
  const {nodes,issues,sourceCanvases}=result;
  console.info('[Ps Bridge timing] PS export',{ms:Date.now()-started,...timing});
  recordStage('host:export',{ms:Date.now()-started,roots:nodes.length,images:timing.images,asset_bytes:assetBytes,descriptors:timing.descriptor});
  if(!nodes.length){
    const report=issues.map(i=>i.code==='EMPTY_PIXEL_LAYER'?{...i,severity:'error' as const,message:'所选像素图层没有可复制的像素。'}:
      i.code==='RASTER_INACTIVE_ADJUSTMENT'?{...i,severity:'error' as const}:i);
    throw new ConversionError(report);
  }
  try{return validatePackage({format:'relay-design-bridge',version:styleVersion(nodes),source:'photoshop',createdAt:new Date().toISOString(),nodes,assets,issues,sourceCanvases});}
  catch(error){
    // A native-only result can still carry an actionable conversion report
    // when an intentionally incomplete node fails package validation.
    assertNoErrors(issues);
    throw error;
  }
}
