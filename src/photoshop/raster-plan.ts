import { issue, type Color, type Issue } from '../shared/model';
import { ConversionError } from '../shared/protocol';
import { blendFromPs, textStyleRanges } from './descriptors';
import { activeLayerEffects, fillOpacityOf, isColorOverlayEffect, readColorOverlay, readGradient, readGradientOverlay, readShadows, visibleLayerEffects } from './styles';

export const psItems=(collection:any):any[]=>collection?Array.from({length:collection.length??0},(_,i)=>collection[i]):[];
const value=(x:any)=>x?._value??x;
export const pixelMaskActive=(d:any)=>
  !!(d.hasUserMask||d.userMaskEnabled===true)&&d.userMaskEnabled!==false;
export const vectorMaskPresent=(d:any)=>!!(d.hasVectorMask||d.vectorMask||d.pathContents);
const vectorMaskActive=(d:any)=>vectorMaskPresent(d)&&d.vectorMaskEnabled!==false;
const adjustmentKinds=new Set([
  'adjustment','brightnesscontrast','channelmixer','colorbalance','colorlookup','curves','exposure',
  'gradientmap','huesaturation','invert','levels','photofilter','posterize','selectivecolor','threshold',
  'vibrance','blackandwhite','blwh','colormixer','brightnessevent',
]);
const normalized=(kind:any)=>String(value(kind)??'').toLowerCase().replace(/[^a-z0-9]/g,'');
export function contentFill(d:any,layer:any,kinds:any):'solid'|'gradient'|undefined{
  const fill=d.adjustment?.[0];
  if(fill?._obj==='solidColorLayer'||(kinds?.SOLIDFILL!=null&&layer.kind===kinds.SOLIDFILL))return 'solid';
  if(fill?._obj==='gradientLayer'||(kinds?.GRADIENTFILL!=null&&layer.kind===kinds.GRADIENTFILL))return 'gradient';
  // Some shape descriptors omit the fill object's class. Only use this
  // fallback for classless descriptors, never for named adjusters.
  if(!fill?._obj&&value(d.layerKind)!==2&&!adjustmentKinds.has(normalized(layer.kind)))
    return fill?.color?'solid':fill?.gradient?'gradient':undefined;
}
export function isShapeVectorMask(d:any,layer:any,kinds:any):boolean {
  if(!vectorMaskPresent(d)||d.textKey||d.artboard||layer.layers||!contentFill(d,layer,kinds))return false;
  const density=value(d.vectorMaskDensity),feather=value(d.vectorMaskFeather);
  const components=(d.pathContents??d.vectorMask)?.pathComponents;
  const operations=new Set((Array.isArray(components)?components:[]).map(c=>value(c.shapeOperation)??'add'));
  const supportedPath=[...operations].every(operation=>['add','subtract','xor'].includes(operation))&&
    (!operations.has('xor')||operations.size===1);
  return d.vectorMaskEnabled!==false&&d.vectorMaskInvert!==true&&d.vectorMaskInverted!==true&&
    (density==null||density===(d.vectorMaskDensity?._unit==='percentUnit'?100:255))&&(!feather||feather===0)&&supportedPath;
}
export interface PsRasterLayer{
  layer:any;
  d:any;
  path:number[];
  parent?:PsRasterLayer;
  children:PsRasterLayer[];
  selected:boolean;
  visible:boolean;
  shown:boolean;
  clipped:boolean;
  adjustment:boolean;
  artboard:boolean;
  shape:boolean;
  mode:string;
  editable:boolean;
  colorOverlay?:Color;
}
export interface PsRasterUnit{
  anchor:PsRasterLayer;
  members:PsRasterLayer[];
  name:string;
  visible:boolean;
  blendMode:string;
  neutralizeMode:boolean;
  reveal?:PsRasterLayer;
  reasons:string[];
}
export interface PsRasterPlan{
  tree:PsRasterLayer[];
  units:Map<number,PsRasterUnit>;
  nativeClips:Map<number,PsRasterLayer[]>;
  consumed:Set<number>;
  omitted:Set<number>;
  confirmation:Issue[];
  report:Issue[];
  key:string;
}
type Candidate={members:PsRasterLayer[];reasons:string[];block?:{node:PsRasterLayer;message:string}};
export function* rasterTree(nodes:PsRasterLayer[]):Generator<PsRasterLayer>{
  for(const node of nodes){yield node;yield* rasterTree(node.children);}
}
const nodeIssue=(node:PsRasterLayer,code:string,message:string,severity:Issue['severity']='error')=>
  issue({id:String(node.layer.id),name:node.layer.name},code,message,severity);
const isContainer=(layer:any)=>layer.layers!=null;
const opacity=(n:PsRasterLayer)=>Number(n.layer.opacity??100);
const activeEffects=(n:PsRasterLayer)=>activeLayerEffects(visibleLayerEffects(n.d));
const hasEffects=(n:PsRasterLayer)=>activeEffects(n).length>0;
const singleBlendEffects=new Set(['dropShadow','innerShadow','outerGlow','innerGlow','frameFX','chromeFX','gradientFill','patternFill']);
function backdropEffect(n:PsRasterLayer):boolean{
  return activeEffects(n).some(([key,e])=>{
    const type=key.replace(/Multi$/,'');
    const overlay=isColorOverlayEffect(key);
    // Compound effects can blend through separate descriptor fields, such as
    // the highlight and shadow channels of Bevel & Emboss.
    if(!overlay&&!singleBlendEffects.has(type))return true;
    const mode=value(e.mode??e.blendMode)??(overlay?'normal':undefined);
    if(mode==='normal')return false;
    // For a normal, full-fill leaf, Color Overlay blends within the original
    // content. A group, a blended base, or a mask can change that backdrop.
    if(overlay&&n.mode==='normal'&&!n.artboard&&!isContainer(n.layer)&&
       fillOpacityOf(n.d.fillOpacity)===255&&!pixelMaskActive(n.d)&&
       !(vectorMaskActive(n.d)&&!n.shape)&&!specialBlend(n))return false;
    const color=e.color,channels=[color?.red,color?.green??color?.grain,color?.blue].map(value);
    // Black Multiply and white Screen are equivalent to straight-alpha
    // Normal compositing for an outer effect.
    if(type==='dropShadow'&&mode==='multiply'&&channels.every(c=>c===0))return false;
    if(type==='outerGlow'&&mode==='screen'&&channels.every(c=>c===255))return false;
    return true;
  });
}
function specialBlend(n:PsRasterLayer):boolean{
  const d=n.d,custom=value(d.knockout??d.blendingOptions?.knockout);
  const restrictions=d.channelRestrictions??d.blendingOptions?.channelRestrictions;
  const channels=new Set((Array.isArray(restrictions)?restrictions:[]).map(entry=>{
    const id=normalized(entry);
    return id==='grain'?'green':id;
  }));
  const customChannels=channels.size>0&&!channels.has('rgb')&&!(channels.has('red')&&channels.has('green')&&channels.has('blue'));
  if((custom&&custom!=='none'&&custom!=='knockoutNone')||d.transparencyShapesLayer===false||
     customChannels)return true;
  const ranges=d.blendRange??d.blendingOptions?.blendRange;
  const defaults:Record<string,number>={srcBlackMin:0,srcBlackMax:0,srcWhiteMin:255,srcWhiteMax:255,
    destBlackMin:0,destBlackMax:0,destWhiteMin:255,destWhiteMax:255,desaturate:255};
  return Array.isArray(ranges)&&ranges.some(range=>Object.entries(defaults).some(([key,base])=>
    range[key]!=null&&value(range[key])!==base));
}
function overlayAsPaint(n:PsRasterLayer,kinds:any):boolean{
  const d=n.d;
  if(n.mode!=='normal'||specialBlend(n)||fillOpacityOf(d.fillOpacity)!==255||
     activeEffects(n).some(([key])=>/^(gradientFill|patternFill)/.test(key)))return false;
  if(d.textKey)return true;
  if(!n.shape||d.strokeStyle?.strokeEnabled||d.strokeStyle?.fillEnabled===false)return false;
  const fill=d.adjustment?.[0];
  if(contentFill(d,n.layer,kinds)==='solid')return !!fill?.color;
  const stops=fill?.gradient?.transparency;
  return Array.isArray(stops)&&stops.length>0&&stops.every(s=>(value(s.opacity)??100)===100);
}
function specialTextStyle(t:any):string|undefined{
  if(!t)return;
  const traits=new Set<string>();
  for(const {style} of textStyleRanges(t)){
    if(value(style.syntheticBold)===true)traits.add('伪粗体');
    if(value(style.syntheticItalic)===true)traits.add('伪斜体');
    if((value(style.baselineShift)??0)!==0)traits.add('基线偏移');
    if((value(style.horizontalScale)??100)!==100||(value(style.verticalScale)??100)!==100)traits.add('字符缩放');
  }
  if(traits.size)return `特殊文字样式（${[...traits].join('、')}）`;
}
function outsideEffect(nodes:PsRasterLayer[],reveal?:PsRasterLayer):PsRasterLayer|undefined{
  for(const n of nodes){
    if(!n.visible&&n!==reveal)continue;
    if(backdropEffect(n))return n;
    if(n.mode==='passThrough'&&!n.clipped){
      const child=outsideEffect(n.children);
      if(child)return child;
    }
  }
}
function outsideBlend(nodes:PsRasterLayer[],reveal?:PsRasterLayer):PsRasterLayer|undefined{
  for(const n of nodes){
    if(!n.visible&&n!==reveal)continue;
    if(specialBlend(n))return n;
    if(n.adjustment)continue;
    if(n.clipped)continue; // Checked with the base's Blend Clipped Layers as Group setting.
    if(n.mode!=='normal'&&n.mode!=='passThrough')return n;
    if(n.mode==='passThrough'){
      const child=outsideBlend(n.children);
      if(child)return child;
    }
  }
}
function pathOrder(a:PsRasterLayer,b:PsRasterLayer):number{
  const length=Math.min(a.path.length,b.path.length);
  for(let i=0;i<length;i++)if(a.path[i]!==b.path[i])return a.path[i]-b.path[i];
  return a.path.length-b.path.length;
}
function kindIs(layer:any,kinds:any,key:string){
  return kinds?.[key]!=null&&kinds[key]===layer.kind;
}
export interface PsRasterOptions{
  autoFallback?:boolean;
  globalAngle?:number;
}
function boxSize(d:any):{width:number;height:number}{
  const r=d?.artboard?.artboardRect??d?.boundsNoEffects??d?.bounds??{};
  const num=(v:any,f=0)=>typeof v==='number'?v:typeof v?._value==='number'?v._value:f;
  return {width:Math.max(.001,num(r.right,1)-num(r.left,0)),height:Math.max(.001,num(r.bottom,1)-num(r.top,0))};
}
function extraFallbackReasons(n:PsRasterLayer,kinds:any,options:PsRasterOptions):string[]{
  if(!options.autoFallback||n.artboard)return [];
  const d=n.d,reasons:string[]=[];
  const fillType=contentFill(d,n.layer,kinds);
  const fill=d.adjustment?.[0];
  const isPixel=(kinds?.NORMAL!=null&&n.layer.kind===kinds.NORMAL)||String(n.layer.kind).toLowerCase().includes('pixel');
  const isPattern=fill?._obj==='patternLayer'||kindIs(n.layer,kinds,'PATTERNFILL');
  const {width,height}=boxSize(d);
  const fillOpacity=fillOpacityOf(d.fillOpacity);
  const fx=visibleLayerEffects(d);
  const activeFx=activeLayerEffects(fx);

  if(isPattern)reasons.push('图案填充');
  if(!isContainer(n.layer)&&!d.textKey&&!fillType&&!n.shape&&!isPixel&&!isPattern){
    reasons.push('特殊图层类型');
  }
  if(activeFx.length){
    if(isPixel){
      reasons.push('带图层样式的像素层');
    }else{
      try{readShadows(fx,{globalAngle:options.globalAngle,tolerant:true});}
      catch{reasons.push('复杂图层样式');}
      const hasGradOverlay=activeFx.some(([k])=>k==='gradientFill'||k==='gradientFillMulti');
      if(hasGradOverlay){
        if(!d.textKey)reasons.push('图层渐变叠加');
        else{
          try{
            readGradientOverlay(fx,width,height,fillOpacity,{tolerant:true});
            const m=d.textKey.transform;
            if(m&&[Number(m.xx??1)-1,Number(m.yx??0),Number(m.xy??0),Number(m.yy??1)-1].some(v=>Math.abs(v)>1e-5)){
              reasons.push('旋转或缩放的文字渐变');
            }
          }catch{reasons.push('复杂文字渐变叠加');}
        }
      }
    }
  }
  if(fillOpacity!==255&&!fill?.color&&!fill?.gradient){
    const validZeroFillTextGrad=!!d.textKey&&fillOpacity===0&&activeFx.some(([k])=>k==='gradientFill'||k==='gradientFillMulti')&&!reasons.includes('复杂文字渐变叠加');
    if(!validZeroFillTextGrad)reasons.push('填充不透明度');
  }
  if(d.textKey){
    if(d.textKey.warp&&value(d.textKey.warp.warpStyle)!=='warpNone'&&value(d.textKey.warp.warpStyle)!=null)reasons.push('变形文字');
    if(value(d.textKey.orientation)&&value(d.textKey.orientation)!=='horizontal')reasons.push('竖排文字');
    const paras=d.textKey.paragraphStyleRange??[];
    if(new Set(paras.map((r:any)=>value(r.paragraphStyle?.align)??'left')).size>1)reasons.push('多段落对齐');
  }
  if((fillType==='gradient'||(n.shape&&fill?.gradient))&&fill?.gradient){
    try{readGradient(fill,width,height,fillOpacity/255,{tolerant:true});}
    catch{reasons.push('复杂渐变填充');}
  }
  if(n.shape){
    const s=d.strokeStyle;
    if(s?.strokeEnabled){
      if(!s.strokeStyleContent?.color&&!s.strokeStyleContent?.gradient)reasons.push('特殊描边');
      else if(s.strokeStyleContent?.gradient){
        try{readGradient(s.strokeStyleContent,width,height,1,{tolerant:true});}
        catch{reasons.push('复杂渐变描边');}
      }
    }
  }
  return [...new Set(reasons)];
}
export async function planPhotoshopRasterization(
  layerRoots:any[], selected:number[], kinds:any, descriptors:Map<number,any>,
  isWhiteFillMask:(layer:any,d:any)=>Promise<boolean>, checkCancel:()=>void,
  options:PsRasterOptions={},
):Promise<PsRasterPlan>{
  const autoFallback=!!options.autoFallback;
  const selectedIds=new Set(selected);
  const candidates:Candidate[]=[],report:Issue[]=[],consumed=new Set<number>();
  const omitted=new Set<number>();
  const nativeClips=new Map<number,PsRasterLayer[]>();
  function build(layers:any[],parent?:PsRasterLayer):PsRasterLayer[]{
    return layers.map((layer,index)=>{
      const d=descriptors.get(layer.id)??{},kind=normalized(layer.kind);
      const fill=contentFill(d,layer,kinds),pattern=d.adjustment?.[0]?._obj==='patternLayer'||kindIs(layer,kinds,'PATTERNFILL');
      const adjustment=!fill&&!pattern&&!d.textKey&&!isContainer(layer)&&
        (value(d.layerKind)===2||adjustmentKinds.has(kind)||Object.keys(kinds??{}).some(key=>adjustmentKinds.has(normalized(key))&&kindIs(layer,kinds,key))||
         (Array.isArray(d.adjustment)&&d.adjustment.length>0&&!!d.adjustment[0]?._obj));
      const artboard=!!d.artboard;
      const visible=layer.visible!==false;
      const n:PsRasterLayer={layer,d,path:[...(parent?.path??[]),index],parent,children:[],
        selected:selectedIds.has(layer.id)||!!parent?.selected,visible,shown:visible&&(parent?.shown??true),
        clipped:layer.isClippingMask===true||d.group===true||d.grouped===true,adjustment,artboard,shape:isShapeVectorMask(d,layer,kinds),
        mode:String(value(d.mode)??(isContainer(layer)&&!artboard?'passThrough':'normal')),
        editable:!!d.textKey||!!fill||isContainer(layer)};
      n.children=build(psItems(layer.layers),n);
      return n;
    });
  }
  const tree=build(layerRoots),all=[...rasterTree(tree)];
  const siblings=(n:PsRasterLayer)=>n.parent?.children??tree;
  const index=(n:PsRasterLayer)=>n.path[n.path.length-1];
  const clipBases=new Map<PsRasterLayer,PsRasterLayer>();
  const bases=new Set<PsRasterLayer>();
  const contributes=(n:PsRasterLayer)=>n.visible&&(!n.clipped||clipBases.get(n)?.visible);
  const lower=(n:PsRasterLayer)=>siblings(n).slice(index(n)+1).filter(s=>contributes(s)&&!s.artboard);
  const upper=(n:PsRasterLayer)=>siblings(n).slice(0,index(n)).some(s=>contributes(s)&&!s.artboard);
  const related=(n:PsRasterLayer)=>n.selected||n.children.some(related);
  const isSmartLayer=(n:PsRasterLayer)=>normalized(n.layer.kind)==='smartobject'||kindIs(n.layer,kinds,'SMARTOBJECT')||
    value(n.d.layerKind)===5||!!n.d.smartObject||!!n.d.smartObjectMore;
  function canNativeClip(base:PsRasterLayer,clipped:PsRasterLayer[]):boolean {
    if(!autoFallback||!base.shape||base.artboard||!base.selected||base.mode!=='normal'||hasEffects(base)||pixelMaskActive(base.d)||specialBlend(base))return false;
    if(extraFallbackReasons(base,kinds,options).length)return false;
    return clipped.every(c=>c.selected&&!c.adjustment&&!isContainer(c.layer)&&!isSmartLayer(c)&&
      c.mode==='normal'&&!hasEffects(c)&&!pixelMaskActive(c.d)&&!(vectorMaskActive(c.d)&&!c.shape)&&
      !specialBlend(c)&&!specialTextStyle(c.d.textKey)&&!extraFallbackReasons(c,kinds,options).length);
  }
  function clips(stack:PsRasterLayer[]){
    let clipped:PsRasterLayer[]=[];
    for(const n of stack){
      if(n.clipped)clipped.push(n);
      else if(clipped.length){
        const members=[...clipped,n];
        bases.add(n);
        for(const clip of clipped)clipBases.set(clip,n);
        if(canNativeClip(n,clipped)){
          nativeClips.set(n.layer.id,clipped);
          for(const clip of clipped)consumed.add(clip.layer.id);
        }else{
          const block=n.artboard?{node:n,message:'剪贴关系跨越画板边界，无法隔离为一张透明 PNG。'}:
            !autoFallback&&value(n.d.blendClipped??n.d.blendingOptions?.blendClipped)===false&&clipped.some(c=>c.visible&&c.mode!=='normal')?
              {node:n,message:'剪贴栈使用了独立的非正常混合，无法可靠隔离底图。'}:undefined;
          candidates.push({members,reasons:['剪贴栈'],block});
        }
        clipped=[];
      }
      clips(n.children);
    }
    if(clipped.length)candidates.push({members:clipped,reasons:['剪贴栈'],block:{node:clipped[0],message:'无法读取剪贴栈的底板。'}});
  }
  clips(tree);
  for(const n of all){
    checkCancel();
    if(n.adjustment){
      if(n.clipped)continue;
      if(!n.visible){
        if(n.selected){consumed.add(n.layer.id);report.push(nodeIssue(n,'RASTER_INACTIVE_ADJUSTMENT','隐藏调整图层未作用于当前图稿，已跳过。','warning'));}
        continue;
      }
      let members=[n,...lower(n)];
      let block:Candidate['block'],groupIssue:Candidate['block'];
      for(let branch=n;branch.parent&&!branch.parent.artboard&&branch.parent.mode==='passThrough'&&branch.parent.visible;branch=branch.parent){
        const container=branch.parent,outside=lower(container);
        if(upper(branch))groupIssue={node:n,message:'此调整图层从穿透组作用于外部图层，同一组里还有位于调整层上方的独立内容，无法在保留这些图层的同时准确隔离。'};
        if(container.clipped||bases.has(container))
          groupIssue={node:n,message:'此调整图层位于同时参与剪贴的穿透组，无法确认其对组外内容的作用范围。'};
        if(outside.length){members=[container,...outside];block=groupIssue;}
      }
      if(members.length>1)candidates.push({members,reasons:['调整图层及其作用范围'],block});
      else if(n.selected){
        consumed.add(n.layer.id);
        report.push(nodeIssue(n,'RASTER_INACTIVE_ADJUSTMENT','调整图层下方没有可合成的可见内容，已跳过。','warning'));
      }
      continue;
    }
    const smart=normalized(n.layer.kind)==='smartobject'||kindIs(n.layer,kinds,'SMARTOBJECT')||
      value(n.d.layerKind)===5||!!n.d.smartObject||!!n.d.smartObjectMore;
    const userMask=pixelMaskActive(n.d);
    const whiteFill=userMask&&n.selected&&!vectorMaskPresent(n.d)&&!!contentFill(n.d,n.layer,kinds)&&await isWhiteFillMask(n.layer,n.d);
    const localMask=(userMask&&!whiteFill)||(vectorMaskActive(n.d)&&!n.shape)||
      ((n.d.hasFilterMask||n.d.filterMask)&&n.d.filterMaskEnabled!==false);
    let rasterOverlay=false;
    try{
      const overlay=readColorOverlay(visibleLayerEffects(n.d));
      if(overlay){
        if(overlayAsPaint(n,kinds))n.colorOverlay=overlay;
        else rasterOverlay=true;
      }
    }catch{rasterOverlay=true;}
    const specialText=specialTextStyle(n.d.textKey);
    const extra=extraFallbackReasons(n,kinds,options);
    const reasons=[...(smart?['智能对象及其外观']:[]),...(localMask?['图层蒙版']:[]),
      ...(rasterOverlay?['颜色叠加']:[]),...(specialText?[specialText]:[]),...extra];
    if(reasons.length)candidates.push({members:[n],reasons,
      ...(n.artboard?{block:{node:n,message:'无法在保留画板背景和结构的同时隔离作用于整板的蒙版或样式。'}}:{})});
  }
  // Retaining a parent style on the editable group would apply it a second
  // time to any child raster that already contains it.
  const styledParents=new Set<PsRasterLayer>();
  for(const c of candidates)for(const n of c.members)for(let parent=n.parent;parent;parent=parent.parent){
    if(!parent.artboard&&hasEffects(parent))styledParents.add(parent);
  }
  for(const n of styledParents)candidates.push({members:[n],reasons:['上级组的图层样式']});

  // A layer can be covered by multiple dependencies, including dependencies
  // of a containing group. Union them before testing or rendering the selection.
  const groups=candidates.map((_,i)=>i),owners=new Map<number,number>();
  function find(i:number):number{
    while(groups[i]!==i){groups[i]=groups[groups[i]];i=groups[i];}
    return i;
  }
  function union(a:number,b:number){groups[find(a)]=find(b);}
  candidates.forEach((c,i)=>c.members.forEach(n=>{
    const owner=owners.get(n.layer.id);
    if(owner===undefined)owners.set(n.layer.id,i);
    else union(i,owner);
  }));
  candidates.forEach((c,i)=>c.members.forEach(n=>{
    for(let parent=n.parent;parent;parent=parent.parent){
      const owner=owners.get(parent.layer.id);
      if(owner!==undefined)union(i,owner);
    }
  }));
  const merged=new Map<number,Candidate[]>();
  candidates.forEach((c,i)=>{const key=find(i),previous=merged.get(key);if(previous)previous.push(c);else merged.set(key,[c]);});
  const units=new Map<number,PsRasterUnit>(),confirmation:Issue[]=[],errors:Issue[]=[];
  for(const component of merged.values()){
    const covered=new Set(component.flatMap(c=>c.members));
    if(![...covered].some(related))continue;
    const members=[...covered].filter(n=>{
      for(let parent=n.parent;parent;parent=parent.parent)if(covered.has(parent))return false;
      return true;
    }).sort(pathOrder);
    const anchor=members[0];
    const block=component.find(c=>c.block)?.block;
    if(block){
      if(autoFallback){
        report.push(nodeIssue(block.node,'RASTER_SCOPE_APPROXIMATED',`${block.message}（已跳过该受限范围，其余图层继续复制）`,'warning'));
        for(const n of rasterTree(members)){omitted.add(n.layer.id);if(!n.artboard)consumed.add(n.layer.id);}
        continue;
      }
      errors.push(nodeIssue(block.node,'RASTER_SCOPE_UNSAFE',block.message));continue;
    }
    if(members.some(n=>n.parent!==anchor.parent||n.artboard)){
      if(autoFallback){
        report.push(nodeIssue(anchor,'RASTER_SCOPE_APPROXIMATED','这些图层的效果跨越独立的组或画板，已跳过该受限范围以保留其余图层。','warning'));
        for(const n of rasterTree(members)){omitted.add(n.layer.id);if(!n.artboard)consumed.add(n.layer.id);}
        continue;
      }
      errors.push(nodeIssue(anchor,'RASTER_SCOPE_UNSAFE','这些图层的效果跨越独立的组或画板，无法保留正确的堆叠和透明度。'));continue;
    }
    const allMembers=[...rasterTree(members)],shown=(n:PsRasterLayer)=>n.shown||(members.length===1&&n===anchor);
    const clippingBase=members.find(n=>bases.has(n));
    const visible=members.some(n=>contributes(n)&&!n.adjustment);
    const reveal=visible?undefined:(clippingBase??members.find(n=>!n.clipped&&!n.adjustment));
    let external=lower(members[members.length-1]).some(n=>!covered.has(n));
    let approximated=false;
    for(let parent=anchor.parent;parent;parent=parent.parent){
      if((!parent.selected&&(opacity(parent)!==100||!['normal','passThrough'].includes(parent.mode)))||
         hasEffects(parent)||specialBlend(parent)){
        if(autoFallback)approximated=true;
        else errors.push(nodeIssue(parent,'RASTER_SCOPE_UNSAFE','选区外的上级组具有独立的样式、透明度或混合设置，无法单独复制其内部栅格结果。'));
      }
      if(parent.artboard){
        external ||= (value(parent.d.artboard.artboardBackgroundType)??3)!==3;
        break;
      }
      if(parent.mode!=='passThrough')break;
      external ||= lower(parent).some(n=>!covered.has(n));
    }
    const advanced=allMembers.find(n=>shown(n)&&specialBlend(n));
    if(advanced){
      if(autoFallback)approximated=true;
      else {errors.push(nodeIssue(advanced,'RASTER_SCOPE_UNSAFE','此图层使用 Blend If、挖空或自定义通道混合，无法可靠分离底图。'));continue;}
    }
    const styledBlend=external?outsideEffect(members,reveal):undefined;
    if(styledBlend){
      if(autoFallback)approximated=true;
      else {errors.push(nodeIssue(styledBlend,'RASTER_SCOPE_UNSAFE','图层样式的混合取决于范围之外的底图，无法把当前效果安全隔离为透明 PNG。'));continue;}
    }
    const blend=outsideBlend(members,reveal);
    let neutralizeMode=false,blendMode='NORMAL';
    if(members.length===1&&blend===anchor&&blendFromPs(anchor.mode)!=='NORMAL'&&(!hasEffects(anchor)||autoFallback)){
      neutralizeMode=true;blendMode=blendFromPs(anchor.mode);
      if(hasEffects(anchor)&&external)approximated=true;
    }else if(external&&blend){
      if(autoFallback)approximated=true;
      else {errors.push(nodeIssue(blend,'RASTER_SCOPE_UNSAFE','非正常混合取决于范围之外的底图，无法把当前效果安全隔离为透明 PNG。'));continue;}
    }
    const reasons=[...new Set(component.flatMap(c=>c.reasons))];
    const name=members.length===1?anchor.layer.name:(clippingBase??anchor).layer.name;
    for(const n of allMembers)consumed.add(n.layer.id);
    let hiddenAncestor=false;
    for(let parent=anchor.parent;parent;parent=parent.parent)if(!parent.selected&&!parent.visible)hiddenAncestor=true;
    units.set(anchor.layer.id,{anchor,members,name,visible:visible&&!hiddenAncestor,blendMode,neutralizeMode,reveal,reasons});
    report.push(nodeIssue(anchor,'RASTERIZED',`已将${reasons.join('、')}复制为透明 PNG（${allMembers.length} 个图层）${approximated?'；含底图混合效果，请核对外观':''}。`,'warning'));
    const added=allMembers.filter(n=>!n.selected&&shown(n));
    const editable=allMembers.filter(n=>n.selected&&n.editable);
    if(added.length||(!autoFallback&&editable.length)){
      const names=(nodes:PsRasterLayer[])=>{
        const limit=8;
        return nodes.slice(0,limit).map(n=>`「${String(n.layer.name).slice(0,80)}」`).join('、')+
          (nodes.length>limit?`等 ${nodes.length} 层`:'');
      };
      const scope=[added.length?`将一并复制未选中的 ${names(added)}`:'',editable.length?`${names(editable)} 将失去图层结构或文字、矢量等编辑能力`:''].filter(Boolean).join('，');
      confirmation.push(nodeIssue(anchor,'RASTER_CONFIRM',`由于${reasons.join('、')}，${scope}，并作为一张透明 PNG 粘贴。`,'warning'));
    }
  }
  if(errors.length)throw new ConversionError(errors);
  const key=JSON.stringify([[...selected].sort((a,b)=>a-b),[...units.values()].map(u=>[
    u.anchor.layer.id,u.visible,u.blendMode,u.reasons,[...rasterTree(u.members)].map(n=>
      [n.layer.id,n.layer.name,n.path,n.visible,n.selected,n.mode,n.clipped,n.adjustment,n.editable]),
  ]),confirmation]);
  return {tree,units,nativeClips,consumed,omitted,confirmation,report,key};
}
