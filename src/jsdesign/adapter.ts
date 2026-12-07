import type { Asset, BridgeNode, BridgePackage, Color, Gradient, Issue, Matrix, Paint, Stroke, TextData, TextStyle } from '../shared/model';
import { BLACK, IDENTITY, colorSchema, issue, walk, countNodes } from '../shared/model';
import { addAsset } from '../shared/assets';
import { fromBase64, toBase64, assertNoErrors, validatePackage, OperationCancelled } from '../shared/protocol';
import { ellipsePath, rectanglePath, inverse, apply, multiply, toSubpaths, pathBounds, bounds } from '../shared/geometry';
import { stackingOrder } from '../shared/stacking';
import { nodeFont, fontIdentity, fontCatalog, planFonts, FontResolutionRequired, type FontOptions } from '../shared/fonts';
import { rebaseGradient,styleIssues,styleVersion,EXPERIMENTAL_STYLES } from '../shared/styles';
import { canonicalText, codePointEnd, alignFactor, baselineOffsetY } from '../shared/text';
import { resetLayoutDiagnostics, recordLayout, recordStage } from '../shared/diagnostics';
import { planPhotoshopImport } from '../photoshop/preflight';
import { supportedBlend } from '../photoshop/descriptors';
import { jsDesignImportIssues } from './preflight';

// Host objects are supplied by jsDesign, not browser DOM or a Figma SDK.
export type JsHost = any;
const matrix=(t:any):Matrix=>t?[t[0][0],t[1][0],t[0][1],t[1][1],t[0][2],t[1][2]]:[...IDENTITY];
const hostMatrix=(m:Matrix)=>[[m[0],m[2],m[4]],[m[1],m[3],m[5]]];
const MIN_NATIVE_SIZE=.01;
const belowNativeMinimum=(width:number,height:number)=>width<MIN_NATIVE_SIZE||height<MIN_NATIVE_SIZE;
function resizeNativeBox(node:any,width:number,height:number){
  node.resize(Math.max(MIN_NATIVE_SIZE,width),Math.max(MIN_NATIVE_SIZE,height));
}
const color=(c:any,opacity=1):Color=>({r:c?.r??0,g:c?.g??0,b:c?.b??0,a:opacity});
const visiblePaints=(p:any)=>Array.isArray(p)?p.filter((x:any)=>x.visible!==false):[];
function solid(p:any):Color { return color(p.color,p.opacity??1); }
function readGradientPaint(node:any,paint:any,issues:Issue[]):Gradient|undefined {
  const raw=paint.gradientStops;
  if(!Array.isArray(raw)||raw.length<2||raw.length>128||
    raw.some(s=>!Number.isFinite(s?.position)||!colorSchema.safeParse({...s.color,a:s.color?.a??1}).success)){
    issues.push(issue(node,'GRADIENT_STOPS_INVALID','渐变需要 2–128 个位置和颜色有效的色标，请检查该图层的渐变。'));
    return;
  }
  const kind=paint.type==='GRADIENT_LINEAR'?'linear':paint.type==='GRADIENT_ANGULAR'?'angular':'radial';
  const stops:Gradient['stops']=raw.map(s=>({position:s.position,color:color(s.color,s.color.a??1)}));
  const min=Math.min(0,...stops.map(s=>s.position)),max=Math.max(1,...stops.map(s=>s.position));
  let transform=matrix(paint.gradientTransform);
  if(min<0||max>1){
    if(kind==='linear'){
      // Remap the same gradient coordinate and its stops together so an
      // extended axis keeps the stop colors and their positions on the layer.
      const span=max-min;
      if(!Number.isFinite(span)){
        issues.push(issue(node,'GRADIENT_STOPS_INVALID','渐变色标的范围过大，请检查该图层的渐变。'));
        return;
      }
      const [a,b,c,d,e,f]=transform;
      transform=[a/span,b,c/span,d,(e/span)-(min/span),f];
      for(const stop of stops)stop.position=(stop.position-min)/span;
    }else if(min>=-1e-6&&max<=1+1e-6){
      for(const stop of stops)stop.position=Math.max(0,Math.min(1,stop.position));
    }else{
      issues.push(issue(node,'GRADIENT_STOPS_OUTSIDE','径向或角度渐变的色标超出 0–100%，请调整该图层的色标。'));
      return;
    }
    if((min < -1e-6||max > 1+1e-6)&&!issues.some(i=>i.nodeId===node.id&&i.code==='GRADIENT_AXIS_EXTENDED')){
      issues.push(issue(node,'GRADIENT_AXIS_EXTENDED','线性渐变轴已延长以保留超出常规范围的色标，请核对外观。','warning'));
    }
  }
  return {type:'gradient',kind,transform,opacity:paint.opacity??1,stops};
}
function readBlendMode(subject:any,node:{id:string;name:string},issues:Issue[],part:string,fallback='NORMAL'):string{
  try{
    const mode=subject.blendMode;
    if(typeof mode==='string'&&mode.trim())return mode;
    if(mode===undefined)return fallback;
  }catch(error){
    if(!/get_blendMode\s*:\s*Value is not a string/i.test(String(error)))throw error;
  }
  const message=`即时设计未能读取${part}的混合模式，已使用默认模式，请核对外观。`;
  if(!issues.some(i=>i.code==='BLEND_MODE_UNREADABLE'&&i.nodeId===node.id&&i.message===message)){
    issues.push(issue(node,'BLEND_MODE_UNREADABLE',message,'warning'));
  }
  return fallback;
}
export function readPaints(node:any,paints:any,issues:Issue[]):Paint[] {
  const result:Paint[]=[];
  for(const p of visiblePaints(paints)) {
    const blendMode=readBlendMode(p,node,issues,'颜色或渐变');
    // jsDesign reads back ordinary paint blending as NOTTHROUGH. This alias is
    // specific to paints; group pass-through and artistic modes are distinct.
    if(blendMode!=='NORMAL'&&blendMode!=='NOTTHROUGH')issues.push(issue(node,'PAINT_BLEND',`填充混合模式 ${blendMode} 尚未等价映射，请使用图层混合模式。`));
    if(p.type==='SOLID')result.push({type:'solid',color:solid(p)});
    else if(['GRADIENT_LINEAR','GRADIENT_RADIAL','GRADIENT_ANGULAR'].includes(p.type)){
      const gradient=readGradientPaint(node,p,issues);
      if(gradient)result.push(gradient);
    }
    else if(p.type!=='IMAGE')issues.push(issue(node,'PAINT_UNSUPPORTED',`暂不能保持 ${p.type} 填充可编辑。`));
  }
  return result;
}
function readStroke(node:any,issues:Issue[]):Stroke|undefined {
  const paints=readPaints(node,node.strokes,issues);
  if(!paints.length||!(node.strokeWeight>0))return;
  if(paints.length>1)issues.push(issue(node,'MULTIPLE_STROKES','多个描边尚不能无损转换。'));
  if(node.strokeCap&&!['NONE','ROUND','SQUARE'].includes(node.strokeCap))issues.push(issue(node,'STROKE_CAP','此路径端点样式尚未实现原生映射。'));
  return {paint:paints[0],width:node.strokeWeight,align:({INSIDE:'inside',OUTSIDE:'outside',CENTER:'center'} as const)[node.strokeAlign as 'INSIDE']||'center',cap:({ROUND:'round',SQUARE:'square',NONE:'butt'} as const)[node.strokeCap as 'ROUND']||'butt',join:({MITER:'miter',ROUND:'round',BEVEL:'bevel'} as const)[node.strokeJoin as 'MITER']||'miter',dash:[...(node.dashPattern||[])]};
}
type ReadTextFills=(from:number,to:number)=>unknown;
const hasPaints=(fills:unknown):fills is any[]=>Array.isArray(fills)&&fills.length>0;
function recoverTextFills(node:any,host:JsHost,from:number,to:number):unknown {
  try{
    const fills=node.getRangeFills?.(from,to);
    if(hasPaints(fills))return fills;
  }catch{}
  const wholeText=from===0&&to===String(node.characters??'').length;
  if(wholeText){
    try{if(hasPaints(node.fills))return node.fills;}catch{}
  }
  try{
    const styleId=node.getRangeFillStyleId?.(from,to)??(wholeText?node.fillStyleId:undefined);
    if(typeof styleId==='string'&&styleId){
      const style=host.getStyleById?.(styleId);
      if(style?.type==='PAINT'&&hasPaints(style.paints))return style.paints;
    }
  }catch{}
}

export function readText(node:any,host:JsHost,issues:Issue[],readInstanceFills?:ReadTextFills):TextData {
  const chars=String(node.characters??''),canonical=canonicalText(chars);
  const fields=['fontName','fontSize','fills','letterSpacing','lineHeight','textDecoration'];
  const optional=(name:string)=>{try{return node[name];}catch(e){issues.push(issue(node,'TEXT_API_LIMIT',`当前宿主不能读取 ${name}，该段落属性未验证；文字本身继续保留。`,'warning'));return undefined;}};
  let segments:any[]=[];
  let gradient:Gradient|undefined,gradientKey:string|undefined,hasSolid=false,mixedGradient=false;
  try{if(chars.length&&typeof node.getStyledTextSegments==='function')segments=node.getStyledTextSegments(fields)||[];}catch{issues.push(issue(node,'TEXT_SEGMENT_FALLBACK','宿主分段读取失败，改用逐段字体接口读取。','warning'));}
  const styleOf=(s:any,from?:number,to?:number):TextStyle=>{
    const whitespaceOnly=from!==undefined&&to!==undefined&&/^[\s\r\n]+$/.test(chars.slice(from,to));
    let fills=s.fills;
    if(!hasPaints(fills)&&from!==undefined&&to!==undefined){
      const recovered=recoverTextFills(node,host,from,to)??readInstanceFills?.(from,to);
      if(hasPaints(recovered))fills=recovered;
    }
    const visible=visiblePaints(fills);
    const priorIssues=issues.length;
    const paints=readPaints(node,visible,issues);
    const paint=visible.length===1?paints[0]:undefined;
    if(!paint){
      if(!whitespaceOnly){
        const detail=Array.isArray(fills)?`${visible.length} 个可见填充${visible.length?`（${visible.map(p=>p.type).join('、')}）`:''}`:'宿主未返回分段填充列表';
        if(visible.length!==1||priorIssues===issues.length)issues.push(issue(node,'TEXT_PAINT',`文字需要单个纯色或渐变填充。当前${detail}。`));
      }
    }
    else if(paint.type==='gradient'){
      if(!whitespaceOnly){
        const key=JSON.stringify(paint);
        if(gradientKey===undefined){gradient=paint;gradientKey=key;}
        else if(key!==gradientKey)mixedGradient=true;
      }
    }else if(!whitespaceOnly)hasSolid=true;
    const rawFont=s.fontName;
    const readable=rawFont&&rawFont!==host.mixed&&typeof rawFont.family==='string'&&typeof rawFont.style==='string';
    if(!readable)issues.push(issue(node,'FONT_UNRESOLVED','无法读取文字字体。'));
    const font=readable?nodeFont(rawFont):undefined;
    const size=Number(s.fontSize)||12;
    const ls=s.letterSpacing;
    const tracking=ls?.unit==='PIXELS'?(ls.value/size)*1000:ls?.unit==='PERCENT'?ls.value*10:0;
    const lh=s.lineHeight;
    const ps=readable&&Object.prototype.hasOwnProperty.call(rawFont,'postScriptName')?rawFont.postScriptName:undefined;
    const style:TextStyle={family:font?.family||'',style:font?.style||'Regular',...(typeof ps==='string'?{postScriptName:ps}:{}),size,color:whitespaceOnly?(paint?.type==='solid'?{...paint.color,a:1}:{...BLACK}):paint?.type==='solid'?paint.color:{...BLACK},tracking,leading:lh?.unit==='PIXELS'?lh.value:lh?.unit==='PERCENT'?size*lh.value/100:null,underline:s.textDecoration==='UNDERLINE',strike:s.textDecoration==='STRIKETHROUGH'};
    return style;
  };
  const runs:TextData['runs']=[];let cursor=0,fallbackReported=false;
  const add=(from:number,to:number,style:TextStyle)=>{from=canonical.offset(from);to=canonical.offset(to);if(to>from)runs.push({from,to,style});};
  function recover(from:number,to:number,neighbor?:TextStyle){
    for(let pos=from;pos<to;){
      const end=codePointEnd(chars,pos),raw:any={};let readable=true;
      for(const field of fields){const getter='getRange'+field[0].toUpperCase()+field.slice(1);try{raw[field]=typeof node[getter]==='function'?node[getter](pos,end):node[field];if((host.mixed!==undefined&&raw[field]===host.mixed)||(['fontName','fontSize','fills'].includes(field)&&raw[field]===undefined))readable=false;}catch{readable=false;}}
      if(readable)add(pos,end,styleOf(raw,pos,end));
      else if(/^[\s\r\n]*$/.test(chars.slice(pos,end))&&neighbor){add(pos,end,neighbor);if(!fallbackReported){issues.push(issue(node,'TEXT_WHITESPACE_STYLE','宿主未返回部分空白／换行的样式，沿用相邻样式；请核对行距。','warning'));fallbackReported=true;}}
      else {issues.push(issue(node,'TEXT_RANGE_UNREADABLE',`无法读取文字第 ${pos+1}–${end} 个 UTF-16 位置的样式；未用首段样式覆盖混排内容。`));return;}
      pos=end;
    }
  }
  for(const s of segments){
    // Some runtimes omit boundaries but return the exact segment characters.
    const from=Number.isInteger(s.start)?s.start:typeof s.characters==='string'&&chars.slice(cursor,cursor+s.characters.length)===s.characters?cursor:NaN;
    const to=Number.isInteger(s.end)?Math.min(s.end,chars.length):typeof s.characters==='string'?from+s.characters.length:NaN;
    // The published runtime uses a literal '/n' placeholder and shifts its
    // start back one character (or returns 0..0 for a leading empty paragraph).
    // Ignore only that known separator; recover its real style through ranges.
    if(s.characters==='/n'&&Number.isInteger(from)&&Number.isInteger(to)&&chars[to]==='\n'&&(from===to||from===to-1)){
      if(!issues.some(i=>i.code==='TEXT_SEGMENT_FALLBACK'&&i.nodeId===node.id))issues.push(issue(node,'TEXT_SEGMENT_FALLBACK','宿主换行样式范围异常，已忽略占位段并重新读取真实换行范围；请核对行距。','warning'));
      continue;
    }
    const split=(pos:number)=>pos>0&&pos<chars.length&&/[\uD800-\uDBFF]/.test(chars[pos-1])&&/[\uDC00-\uDFFF]/.test(chars[pos]);
    if(!Number.isInteger(from)||!Number.isInteger(to)||from<cursor||to<=from||to>chars.length||split(from)||split(to)){
      issues.push(issue(node,'TEXT_RANGE_INVALID','宿主返回的文字样式范围重叠或无效，请复制布局诊断。'));
      continue;
    }
    const style=styleOf(s,from,to);if(from>cursor)recover(cursor,from,runs[runs.length-1]?.style||style);
    add(from,to,style);cursor=to;
  }
  if(!segments.length&&chars.length){
    const raw:any={};let uniform=true;for(const field of fields)try{raw[field]=node[field];if((host.mixed!==undefined&&raw[field]===host.mixed)||(['fontName','fontSize','fills'].includes(field)&&raw[field]===undefined))uniform=false;}catch{uniform=false;}
    if(uniform){add(0,chars.length,styleOf(raw,0,chars.length));cursor=chars.length;}
  }
  if(cursor<chars.length)recover(cursor,chars.length,runs[runs.length-1]?.style);
  if(optional('hasMissingFont'))issues.push(issue(node,'MISSING_SOURCE_FONT','源文件存在缺失字体，请先补齐字体。'));
  // The current jsDesign getter displays an unsupported-property toast and
  // returns 0. Catching exceptions cannot make that probe safe. Only read an
  // ordinary own data property; never invoke the native/prototype accessor.
  let paragraphIndent:number|undefined;
  const indent=Object.getOwnPropertyDescriptor(node,'paragraphIndent');
  if(indent&&'value' in indent&&typeof indent.value==='number'){
    if(indent.value!==0&&Number.isFinite(indent.value))paragraphIndent=indent.value;
  }else if(!issues.some(i=>i.code==='TEXT_API_LIMIT'&&i.message.includes('paragraphIndent')))issues.push(issue(node,'TEXT_API_LIMIT','当前宿主的 paragraphIndent 接口不可安全读取，已跳过；段落缩进未核验，请检查排版。','warning'));
  const spacing=optional('paragraphSpacing');
  const paragraphSpacing=typeof spacing==='number'&&spacing>0&&Number.isFinite(spacing)?spacing:undefined;
  const auto=node.textAutoResize;
  const vAlign=({TOP:'top',CENTER:'center',BOTTOM:'bottom'} as const)[node.textAlignVertical as 'TOP'];
  if(gradient&&(mixedGradient||hasSolid))issues.push(issue(node,'TEXT_MIXED_GRADIENT','同一文字层必须使用同一个渐变，暂不转换分段渐变或纯色与渐变混排。'));
  return {characters:canonical.characters,runs,align:({LEFT:'left',CENTER:'center',RIGHT:'right',JUSTIFIED:'justify'} as const)[node.textAlignHorizontal as 'LEFT']||'left',...(vAlign&&vAlign!=='top'?{vAlign}:{}),...(paragraphSpacing?{paragraphSpacing}:{}),...(paragraphIndent?{paragraphIndent}:{}),mode:auto==='WIDTH_AND_HEIGHT'?'point':'box',layout:auto==='WIDTH_AND_HEIGHT'?'auto-width':auto==='HEIGHT'?'auto-height':'fixed',...(gradient?{gradient}:{})};
}
type InstancePath={instance:any;indices:number[]};
function findInstancePath(node:any):InstancePath|undefined {
  const indices:number[]=[];
  let path:InstancePath|undefined;
  for(let parent=node.parent;parent&&parent.type!=='PAGE'&&parent.type!=='DOCUMENT';parent=node.parent){
    const index=parent.children?.findIndex((child:any)=>child.id===node.id)??-1;
    if(index<0)break;
    indices.unshift(index);
    if(parent.type==='INSTANCE')path={instance:parent,indices:[...indices]};
    node=parent;
  }
  return path;
}
function readInstanceText(node:any,host:JsHost,issues:Issue[],path:InstancePath):TextData {
  let clone:any,detached:any,peer:any,attempted=false,recovered=false;
  try{
    return readText(node,host,issues,(from,to)=>{
      if(!attempted){
        attempted=true;
        try{
          const candidate=path.instance.clone?.();
          if(!candidate||candidate===path.instance||(candidate.id!=null&&candidate.id===path.instance.id))return;
          clone=candidate;
          if(typeof host.currentPage?.appendChild==='function'&&clone.parent!==host.currentPage){
            try{host.currentPage.appendChild(clone);}catch{}
          }
          detached=clone?.detachInstance?.();
          if(detached===path.instance||(detached?.id!=null&&detached.id===path.instance.id)){detached=undefined;return;}
          let source=path.instance,target=detached;
          for(const index of path.indices){
            source=source.children?.[index];
            target=target?.children?.[index];
            if(!target||!source||target.type!==source.type||target.name!==source.name||target.id===source.id)return;
            if(target.type==='INSTANCE')target=target.detachInstance?.();
          }
          if(target?.type==='TEXT'&&target.characters===node.characters)peer=target;
        }catch{}
      }
      if(!peer)return;
      const fills=recoverTextFills(peer,host,from,to);
      if(hasPaints(fills)&&!recovered){
        issues.push(issue(node,'INSTANCE_TEXT_FILL_RECOVERED','已从组件的临时副本读取文字填充，请核对外观。','warning'));
        recovered=true;
      }
      return fills;
    });
  }finally{
    try{if(detached&&detached!==path.instance&&(detached.id==null||detached.id!==path.instance.id)&&!detached.removed)detached.remove();}
    finally{if(clone&&clone!==path.instance&&(clone.id==null||clone.id!==path.instance.id)&&clone!==detached&&!clone.removed)clone.remove();}
  }
}
function base(node:any,issues:Issue[]):BridgeNode {
  const identity={id:String(node.id),name:String(node.name||node.type)};
  return {...identity,type:'vector',width:Math.max(1e-3,node.width||1),height:Math.max(1e-3,node.height||1),transform:matrix(node.relativeTransform),visible:node.visible!==false,opacity:node.opacity??1,blendMode:readBlendMode(node,identity,issues,'图层'),children:[],fills:[]};
}
const RASTER_REASON_LABELS:Record<string,string>={
  MASK_UNSUPPORTED:'蒙版',
  EFFECT_UNSUPPORTED:'复杂效果或模糊',
  IMAGE_EFFECT_UNVERIFIED:'带效果图片',
  IMAGE_DECORATION:'圆角或描边图片',
  IMAGE_SKEW:'斜切或镜像图片',
  TEXT_STROKE_UNSUPPORTED:'文字描边',
  TEXT_PAINT:'复杂文字填充',
  TEXT_MIXED_GRADIENT:'混排文字渐变',
  TEXT_ALPHA:'半透明文字填充',
  TEXT_TRANSFORM:'非等比或斜切文字',
  PARAGRAPH_SPACING:'段间距或缩进',
  FRAME_CORNERS:'圆角裁切容器',
  NESTED_ARTBOARD:'内部裁切容器',
  CONTAINER_STROKE:'容器描边',
  FRAME_IMAGE_FILL:'复杂画板背景',
  CORNER_SMOOTHING:'平滑圆角',
  MULTIPLE_FILLS:'多重填充',
  MULTIPLE_STROKES:'多重描边',
  PAINT_UNSUPPORTED:'特殊填充',
  PAINT_BLEND:'填充混合模式',
  STROKE_CAP:'特殊端点描边',
  STROKE_TRANSFORM:'缩放或斜切描边',
  STYLE_TRANSFORM:'旋转或缩放的效果图层',
  GRADIENT_GEOMETRY:'椭圆渐变',
  GRADIENT_STOPS_OUTSIDE:'超范围渐变色标',
  BLEND_UNSUPPORTED:'特殊混合模式',
  ARTBOARD_TRANSFORM:'旋转或镜像画板',
  NODE_UNSUPPORTED:'特殊矢量节点',
};
function rasterReasonLabel(code:string):string {
  return RASTER_REASON_LABELS[code]||'不兼容的原生属性';
}
function hasHiddenAncestor(node:any):boolean {
  for(let p=node?.parent;p&&p.type!=='PAGE'&&p.type!=='DOCUMENT';p=p.parent){
    if(p.visible===false)return true;
  }
  return false;
}
function hasCropTransform(paint:any):boolean {
  return !!paint&&(paint.scaleMode==='CROP'||paint.scaleMode==='TILE'||Array.isArray(paint.imageTransform)||(typeof paint.rotation==='number'&&Math.abs(paint.rotation)>1e-6)||typeof paint.scalingFactor==='number');
}
function isAxisAlignedUnitScale(m:Matrix):boolean {
  return Math.abs(m[1])<1e-4&&Math.abs(m[2])<1e-4&&Math.abs(m[0]-1)<1e-3&&Math.abs(m[3]-1)<1e-3;
}
const BRIDGE_ID_KEY='psBridgeId';
function readOrAssignBridgeId(node:any):string|undefined {
  if(typeof node?.getPluginData!=='function')return undefined;
  try{
    const existing=node.getPluginData(BRIDGE_ID_KEY);
    if(typeof existing==='string'&&existing.trim())return existing.trim();
    const id=`jsd:${String(node.id)}`;
    if(typeof node.setPluginData==='function')try{node.setPluginData(BRIDGE_ID_KEY,id);}catch{}
    return id;
  }catch{return undefined;}
}
export async function exportSelection(host:JsHost,progress:(message:string)=>void=()=>{},experimentalStyles=EXPERIMENTAL_STYLES,shouldCancel?:()=>boolean,autoFallback=false):Promise<BridgePackage> {
  resetLayoutDiagnostics('jsdesign-export');
  const issues:Issue[]=[],assets:Record<string,Asset>={};let assetBytes=0;
  const imageSources:{source:any;node:BridgeNode;backgroundPaint?:any;backgroundPaints?:any[];unrounded?:boolean;world?:Matrix}[]=[];
  const sourceNodes=new Map<string,any>(),parentWorlds=new Map<string,Matrix>(),nodeParents=new Map<string,BridgeNode>();
  const maskedContainers=new Set<string>(),rootIdsSet=new Set<string>();
  const selected:any[]=Array.from(host.currentPage.selection);
  const selectedIds=new Set(selected.map(n=>n.id));
  const roots=stackingOrder(selected.filter(n=>{let p=n.parent;while(p){if(selectedIds.has(p.id))return false;p=p.parent;}return true;}),host.currentPage,p=>p.children||[]);
  if(!roots.length)throw new Error('请先选择一个画板或图层。');
  recordStage('host:export-start',{selected:selected.length,roots:roots.length,autoFallback});
  async function serialize(node:any,root=false,parentId?:string,instancePath?:InstancePath,parentWorld:Matrix=[...IDENTITY],allowNativeMask=false):Promise<BridgeNode> {
    if(shouldCancel&&shouldCancel())throw new OperationCancelled();
    const n=base(node,issues);
    if(root){
      n.transform=matrix(node.absoluteTransform);
      rootIdsSet.add(n.id);
      const bridgeId=readOrAssignBridgeId(node);
      if(bridgeId)n.bridgeId=bridgeId;
    }
    sourceNodes.set(n.id,node);
    parentWorlds.set(n.id,root?[...IDENTITY]:parentWorld);
    let nodeWorld=multiply(root?IDENTITY:parentWorld,n.transform);
    try{if(node.absoluteTransform)nodeWorld=matrix(node.absoluteTransform);}catch{}
    progress(`正在读取 ${n.name}`);
    if(node.isMask){
      if(allowNativeMask)n.isMask=true;
      else issues.push(issue(n,'MASK_UNSUPPORTED','蒙版尚未通过双向原生转换验证；本次复制已阻止，避免丢失内容。'));
    }
    const effects=visiblePaints(node.effects);
    for(const e of effects){
      const hasSpread=typeof e.spread==='number'&&e.spread>0;
      if(!['DROP_SHADOW','INNER_SHADOW'].includes(e.type)||(hasSpread&&!autoFallback)||e.showShadowBehindNode===true)issues.push(issue(n,'EFFECT_UNSUPPORTED','此效果含未支持的发光、模糊、扩展或透出阴影参数，未自动降级。'));
      else {n.effects=n.effects||[];n.effects.push({type:e.type==='DROP_SHADOW'?'drop-shadow':'inner-shadow',color:color(e.color,e.color.a??1),offset:[e.offset.x,e.offset.y],radius:e.radius,spread:hasSpread?e.spread:0,blendMode:readBlendMode(e,n,issues,'阴影','MULTIPLY'),visible:true});}
    }
    if(n.effects?.length&&visiblePaints(node.fills).some((p:any)=>p.type==='IMAGE'))issues.push(issue(n,'IMAGE_EFFECT_UNVERIFIED','带效果图片的像素读取尚未验证，暂不转换以避免阴影重复。'));
    if(node.type==='COMPONENT'||node.type==='COMPONENT_SET'){
      if(autoFallback)issues.push(issue(n,'COMPONENT_AS_LAYERS','主组件或组件集按当前内容复制为可编辑图层，与组件库独立。','warning'));
      else issues.push(issue(n,'COMPONENT_UNSUPPORTED','主组件或组件集不能直接映射到 PS，请复制画布上的组件实例。'));
    }
    if(['FRAME','GROUP','COMPONENT','COMPONENT_SET','INSTANCE'].includes(node.type)) {
      const instance=node.type==='INSTANCE';
      const frameLike=node.type==='FRAME'||instance||(autoFallback&&(node.type==='COMPONENT'||node.type==='COMPONENT_SET'));
      if(instance&&!instancePath)instancePath={instance:node,indices:[]};
      n.clipsContent=node.clipsContent??false;
      n.type=node.type==='FRAME'||((instance||frameLike)&&n.clipsContent)?'frame':'group';
      if(instance)issues.push(issue(n,'INSTANCE_AS_LAYERS','组件实例按当前内容复制为可编辑图层，目标稿中的图层与组件库独立。','warning'));
      const paints=visiblePaints(node.fills);
      const imagePaint=paints.find((p:any)=>p.type==='IMAGE');
      const splitMultiBackground=autoFallback&&!!imagePaint&&paints.length>1&&frameLike;
      const splitBackground=!!imagePaint&&(paints.length===1||splitMultiBackground)&&frameLike;
      if(!splitMultiBackground)n.fills=readPaints(n,node.fills,issues);
      else n.fills=[];
      const rawStrokes=visiblePaints(node.strokes);
      let frameStrokeBorder:BridgeNode|undefined;
      if(rawStrokes.length){
        if(autoFallback&&frameLike&&node.strokeWeight>0){
          const strokeIssues:Issue[]=[];
          const parsedStroke=readStroke(node,strokeIssues);
          if(parsedStroke&&!strokeIssues.some(i=>i.severity==='error')){
            const radius=node.cornerRadius??0;
            const corners=[node.topLeftRadius??radius,node.topRightRadius??radius,node.bottomRightRadius??radius,node.bottomLeftRadius??radius].map(v=>typeof v==='number'?v:0);
            frameStrokeBorder={id:`${n.id}-stroke-border`,name:`${n.name} · 边框`,type:'vector',width:n.width,height:n.height,
              transform:[...IDENTITY],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:[],stroke:parsedStroke,paths:rectanglePath(n.width,n.height,corners)};
            issues.push(...strokeIssues);
          }else issues.push(issue(n,'CONTAINER_STROKE','容器描边尚未映射到 PS 画板，当前版本不自动拆成额外图层。'));
        }else issues.push(issue(n,'CONTAINER_STROKE','容器描边尚未映射到 PS 画板，当前版本不自动拆成额外图层。'));
      }
      if(imagePaint&&!splitBackground)issues.push(issue(n,'FRAME_IMAGE_FILL','仅支持画板或组件实例的单一图片背景；请将叠加填充拆为独立图层。'));
      let children=node.children||[];
      if(instance&&!Array.isArray(node.children)){
        issues.push(issue(n,'INSTANCE_CHILDREN_UNREADABLE','即时设计没有返回组件实例的子图层，请检查源组件。'));
        children=[];
      }
      const activeMasks=children.filter((c:any)=>c&&c.isMask&&c.visible!==false);
      // A simple native vector mask at the bottom of a GROUP can map directly to a PS clipping mask!
      const simpleNativeMask=autoFallback&&node.type==='GROUP'&&activeMasks.length===1&&children[0]===activeMasks[0]&&
        ['RECTANGLE','ELLIPSE','VECTOR'].includes(children[0].type)&&children.length>1;
      if(autoFallback&&activeMasks.length&&!simpleNativeMask){
        if(!root)maskedContainers.add(n.id);
        else issues.push(issue(n,'MASK_ROOT_APPROXIMATED','根画板顶层包含蒙版，已保留其余可编辑图层；建议将蒙版与被遮罩图层编组以获得最佳保真效果。','warning'));
      }
      for(let i=0;i<children.length;i++){
        const childPath=instancePath&&{instance:instancePath.instance,indices:[...instancePath.indices,i]};
        const child=await serialize(children[i],false,n.id,childPath,nodeWorld,simpleNativeMask&&i===0);
        nodeParents.set(child.id,n);
        n.children.push(child);
      }
      if(simpleNativeMask){
        issues.push(issue(n,'MASK_NATIVE','已将蒙版组映射为可编辑剪贴蒙版。','warning'));
      }
      if(node.type==='GROUP'||instance) {
        // jsDesign GROUP children expose page-relative coordinates in its plugin runtime.
        // Derive all children from absolute matrices instead of assuming x/y semantics.
        for(let i=0;i<n.children.length;i++){
          if(node.absoluteTransform&&children[i].absoluteTransform){
            n.children[i].transform=multiply(inverse(matrix(node.absoluteTransform)),matrix(children[i].absoluteTransform));
          }
        }
      }
      if(frameLike){
        const radius=node.cornerRadius??0;
        const corners=[node.topLeftRadius??radius,node.topRightRadius??radius,node.bottomRightRadius??radius,node.bottomLeftRadius??radius].map(v=>typeof v==='number'?v:0);
        if(corners.some(v=>v>0)){
          const clipsChildren=n.clipsContent&&n.children.length>0;
          const styledBackground=(n.fills.length>0||splitBackground)&&(n.effects?.length||(node.cornerSmoothing??0)!==0);
          if(clipsChildren||styledBackground){
            if(autoFallback&&root&&n.children.length>0){
              // Never flatten the entire root artboard into one PNG just because
              // the root frame has rounded corners; preserve editable children.
              issues.push(issue(n,'FRAME_CORNERS_APPROXIMATED','根画板的圆角裁切暂无法原生保留，已保留全部内部可编辑图层。','warning'));
              if(n.fills.length===1){
                const background:BridgeNode={id:`${n.id}-rounded-background`,name:`${n.name} · 圆角背景`,type:'vector',width:n.width,height:n.height,
                  transform:[...IDENTITY],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:n.fills,paths:rectanglePath(n.width,n.height,corners)};
                n.fills=[];
                nodeParents.set(background.id,n);
                n.children.unshift(background);
              }
            }else{
              issues.push(issue(n,'FRAME_CORNERS','当前版本无法保留此容器的圆角裁切、平滑圆角或圆角背景效果。'));
            }
          }else if(n.fills.length===1){
            const background:BridgeNode={id:`${n.id}-rounded-background`,name:`${n.name} · 圆角背景`,type:'vector',width:n.width,height:n.height,
              transform:[...IDENTITY],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:n.fills,paths:rectanglePath(n.width,n.height,corners)};
            n.fills=[];
            nodeParents.set(background.id,n);
            n.children.unshift(background);
          }
        }
        if(splitBackground){
          const background:BridgeNode={id:n.id+'-image-background',name:n.name+' · 图片背景',type:'image',
            width:n.width,height:n.height,transform:[...IDENTITY],opacity:1,visible:true,blendMode:'NORMAL',fills:[],children:[]};
          nodeParents.set(background.id,n);
          n.children.unshift(background);
          imageSources.push({source:node,node:background,backgroundPaint:imagePaint,...(splitMultiBackground?{backgroundPaints:paints}:{})});
          issues.push(issue(n,'FRAME_IMAGE_AS_LAYER','画板图片填充已拆为底部图片层，保留当前裁切和透明度。','warning'));
        }
        if(frameStrokeBorder){
          nodeParents.set(frameStrokeBorder.id,n);
          n.children.push(frameStrokeBorder);
        }
      }
    } else if(node.type==='TEXT') {
      n.type='text';n.text=instancePath?readInstanceText(node,host,issues,instancePath):readText(node,host,issues);
      if(visiblePaints(node.strokes).length)issues.push(issue(n,'TEXT_STROKE_UNSUPPORTED','文字描边暂不能保持可编辑地传递。'));
    } else if(visiblePaints(node.fills).some((p:any)=>p.type==='IMAGE')) {
      const fills=visiblePaints(node.fills);
      const radii=[node.topLeftRadius??node.cornerRadius??0,node.topRightRadius??node.cornerRadius??0,node.bottomRightRadius??node.cornerRadius??0,node.bottomLeftRadius??node.cornerRadius??0].map(v=>typeof v==='number'?v:0);
      const isRoundedRect=node.type==='RECTANGLE'&&radii.some(v=>v>0);
      const isFullEllipse=node.type==='ELLIPSE'&&(!node.arcData||(node.arcData.innerRadius===0&&Math.abs(node.arcData.endingAngle-node.arcData.startingAngle-Math.PI*2)<1e-4));
      const canNativeMaskImage=autoFallback&&fills.length===1&&!visiblePaints(node.strokes).length&&!n.effects?.length&&(node.cornerSmoothing??0)===0&&
        (isRoundedRect||isFullEllipse)&&!hasCropTransform(fills[0])&&typeof host.createRectangle==='function';
      if(canNativeMaskImage){
        n.type='group';
        const maskPaths=isFullEllipse?ellipsePath(n.width,n.height):rectanglePath(n.width,n.height,radii);
        const maskNode:BridgeNode={id:`${n.id}-mask`,name:`${n.name} · 蒙版形状`,type:'vector',width:n.width,height:n.height,
          transform:[...IDENTITY],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:[{type:'solid',color:{r:1,g:1,b:1,a:1}}],paths:maskPaths,isMask:true};
        const photoNode:BridgeNode={id:`${n.id}-photo`,name:`${n.name} · 图片`,type:'image',width:n.width,height:n.height,
          transform:[...IDENTITY],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:[]};
        nodeParents.set(maskNode.id,n);
        nodeParents.set(photoNode.id,n);
        n.children=[maskNode,photoNode];
        imageSources.push({source:node,node:photoNode,backgroundPaint:fills[0],unrounded:true,world:nodeWorld});
        issues.push(issue(n,'MASK_NATIVE','已将圆角/圆形图片拆为可编辑形状剪贴蒙版与图片层。','warning'));
      }else{
        n.type='image';
        if(fills.length!==1||node.type!=='RECTANGLE'||[node.cornerRadius,node.topLeftRadius,node.topRightRadius,node.bottomLeftRadius,node.bottomRightRadius].some(v=>typeof v==='number'&&v>0)||visiblePaints(node.strokes).length)issues.push(issue(n,'IMAGE_DECORATION','图片包含叠加填充、形状裁切或描边，当前版本不把这些属性烘焙成图片。'));
        const singleImagePaint=fills.length===1&&node.type==='RECTANGLE'&&fills[0]?.type==='IMAGE'?fills[0]:undefined;
        imageSources.push({source:node,node:n,world:nodeWorld,...(singleImagePaint&&!hasCropTransform(singleImagePaint)&&typeof host.createRectangle==='function'?{backgroundPaint:singleImagePaint}:{})});
      }
    } else {
      n.type='vector';n.fills=readPaints(n,node.fills,issues);n.stroke=readStroke(node,issues);
      if(node.type==='RECTANGLE') {
        if((node.cornerSmoothing??0)!==0)issues.push(issue(n,'CORNER_SMOOTHING','平滑圆角暂不能保持参数可编辑。'));
        n.paths=rectanglePath(n.width,n.height,[node.topLeftRadius??node.cornerRadius??0,node.topRightRadius??node.cornerRadius??0,node.bottomRightRadius??node.cornerRadius??0,node.bottomLeftRadius??node.cornerRadius??0].map(x=>typeof x==='number'?x:0));
      } else if(node.type==='ELLIPSE'&&(!node.arcData||(node.arcData.innerRadius===0&&Math.abs(node.arcData.endingAngle-node.arcData.startingAngle-Math.PI*2)<1e-4)))n.paths=ellipsePath(n.width,n.height);
      else if(node.type==='LINE')n.paths=[{d:`M0 0L${n.width} ${node.height||0}`,winding:'nonzero'}];
      else {
        const hasPath=(paths:any)=>Array.isArray(paths)&&paths.some(p=>typeof p.data==='string'&&p.data.trim());
        const paths=hasPath(node.vectorPaths)?node.vectorPaths:node.fillGeometry;
        if(paths?.length)n.paths=paths.map((p:any)=>({d:p.data,winding:p.windingRule==='EVENODD'?'evenodd':'nonzero'}));
        else {issues.push(issue(n,'NODE_UNSUPPORTED',`无法读取“${n.name}”（${node.type}）的原生路径，请检查源图层。`));n.paths=[];}
      }
    }
    // Diagnostics only: stable source node id + parent id let both hosts be
    // compared without carrying layer names or text into the report.
    let world:[number,number,number,number,number,number]=n.transform;
    try{world=matrix(node.absoluteTransform);}catch{}
    const sx=Math.hypot(world[0],world[1]),sy=Math.hypot(world[2],world[3]);
    let renderBounds:NonNullable<TextData['sourceBounds']>|undefined;
    try{const b=node.absoluteRenderBounds;if(b&&['x','y','width','height'].every(k=>typeof b[k]==='number'&&Number.isFinite(b[k])))renderBounds={x:b.x,y:b.y,width:b.width,height:b.height};}catch{}
    const entry:Record<string,unknown>={nodeId:n.id,parentId:parentId??null,type:n.type,sourceSize:[n.width,n.height],transform:n.transform,worldTransform:world,worldBox:{x:world[4],y:world[5],width:n.width*sx,height:n.height*sy},visible:n.visible,opacity:n.opacity,...(renderBounds?{renderBounds}:{})};
    if(n.type==='text'&&n.text){
      try{
        const geometry=node.fillGeometry;
        if(Array.isArray(geometry)){
          const outlines=geometry.filter(p=>typeof p?.data==='string'&&p.data.trim())
            .map(p=>({d:p.data,winding:'nonzero' as const}));
          n.text.sourceBounds=pathBounds(outlines,world);
        }
      }catch{}
      if(!n.text.sourceBounds&&!n.effects?.length&&renderBounds&&renderBounds.width>0&&renderBounds.height>0){
        // jsDesign absoluteRenderBounds on TEXT is often union(layoutBox, glyphOverhang),
        // which keeps the empty top leading/empty-line height instead of a tight ink box.
        // Only treat renderBounds as tight glyph sourceBounds when it is genuinely inset
        // vertically inside the layout box (tighter than the box, not taller/equal).
        if(renderBounds.y>world[5]+.5&&renderBounds.height<n.height*sy-.5){
          n.text.sourceBounds=renderBounds;
        }
      }
      if(n.text.sourceBounds)entry.sourceBounds=n.text.sourceBounds;
      entry.textBox=[n.width,n.height];entry.align=n.text.align;entry.layout=n.text.layout;entry.length=n.text.characters.length;entry.runs=n.text.runs.length;entry.fontSizes=[...new Set(n.text.runs.map(r=>r.style.size))];entry.ranges=n.text.runs.map(r=>[r.from,r.to]);
    }
    if(n.type==='vector'&&n.paths?.length){try{const contours=toSubpaths(n.paths,world),anchors=contours.flatMap(c=>c.points.map(p=>p.anchor));entry.pathCount=n.paths.length;entry.contours=contours.length;entry.anchorCount=anchors.length;if(anchors.length)entry.pathBounds={left:Math.min(...anchors.map(p=>p[0])),top:Math.min(...anchors.map(p=>p[1])),right:Math.max(...anchors.map(p=>p[0])),bottom:Math.max(...anchors.map(p=>p[1]))};}catch{}}
    if(n.type==='frame'||n.type==='group')entry.clipsContent=n.clipsContent;
    recordLayout(entry);
    return n;
  }
  const nodes:BridgeNode[]=[];for(const r of roots)nodes.push(await serialize(r,true,undefined,findInstancePath(r)));
  const computeRenderBox=(source:any,node:BridgeNode,parentWorld:Matrix):{x:number;y:number;width:number;height:number}=>{
    try{
      const raw=source.absoluteRenderBounds;
      if(raw&&typeof raw.x==='number'&&typeof raw.y==='number'&&typeof raw.width==='number'&&typeof raw.height==='number'&&
        Number.isFinite(raw.x)&&Number.isFinite(raw.y)&&raw.width>0&&raw.height>0){
        return {x:raw.x,y:raw.y,width:raw.width,height:raw.height};
      }
    }catch{}
    let world=multiply(parentWorld,node.transform);
    try{if(source.absoluteTransform)world=matrix(source.absoluteTransform);}catch{}
    const box=bounds([{width:Math.max(1e-3,source.width||node.width),height:Math.max(1e-3,source.height||node.height),transform:world}]);
    return {x:box.left,y:box.top,width:Math.max(1e-3,box.right-box.left),height:Math.max(1e-3,box.bottom-box.top)};
  };
  const rasterFallbackSources:{source:any;node:BridgeNode;parentWorld:Matrix;rb:{x:number;y:number;width:number;height:number};reasons:string[]}[]=[];
  const fallbackCodes=new Set<string>();
  if(autoFallback){
    const canExport=(id:string)=>{
      const src=sourceNodes.get(id);
      return !!src&&(typeof src.exportAsync==='function'||typeof src.clone==='function');
    };
    const collectSubtreeIds=(node:BridgeNode,out:Set<string>)=>{
      out.add(node.id);
      for(const c of node.children)collectSubtreeIds(c,out);
    };
    for(let pass=0;pass<2;pass++){
      const targetIssues=planPhotoshopImport(nodes,experimentalStyles,true).issues.filter(i=>i.severity==='error');
      const errorReasons=new Map<string,Set<string>>();
      const errorCodeMap=new Map<string,Set<string>>();
      const addReason=(id:string,code:string)=>{
        let targetId=id;
        // Synthetic helper layers (e.g. rounded background / stroke border) promote to their parent.
        if(!sourceNodes.has(targetId)&&nodeParents.has(targetId))targetId=nodeParents.get(targetId)!.id;
        // A mask child affects its siblings, so promote to its containing group/frame
        // UNLESS that parent is a root artboard (never flatten the whole root artboard!).
        if(code==='MASK_UNSUPPORTED'&&nodeParents.has(targetId)){
          const parent=nodeParents.get(targetId)!;
          if(!rootIdsSet.has(parent.id))targetId=parent.id;
        }
        let set=errorReasons.get(targetId);
        if(!set){set=new Set<string>();errorReasons.set(targetId,set);}
        set.add(rasterReasonLabel(code));
        let cset=errorCodeMap.get(targetId);
        if(!cset){cset=new Set<string>();errorCodeMap.set(targetId,cset);}
        cset.add(code);
      };
      for(const id of maskedContainers)addReason(id,'MASK_UNSUPPORTED');
      for(const item of issues)if(item.severity==='error')addReason(item.nodeId,item.code);
      for(const item of targetIssues)addReason(item.nodeId,item.code);
      if(!errorReasons.size)break;
      const converted:BridgeNode[]=[];
      const pick=(list:BridgeNode[])=>{
        for(const node of list){
          if(errorReasons.has(node.id)&&canExport(node.id)){
            converted.push(node);
            continue;
          }
          pick(node.children);
        }
      };
      pick(nodes);
      if(!converted.length)break;
      for(const target of converted){
        const covered=new Set<string>();
        collectSubtreeIds(target,covered);
        const reasons=new Set<string>();
        for(const id of covered){
          const list=errorReasons.get(id);
          if(list)for(const r of list)reasons.add(r);
          const clist=errorCodeMap.get(id);
          if(clist)for(const c of clist)fallbackCodes.add(c);
        }
        // Drop native image exports that are now inside this rasterized subtree.
        for(let i=imageSources.length-1;i>=0;i--){
          if(covered.has(imageSources[i].node.id))imageSources.splice(i,1);
        }
        // Clear resolved issues on the covered subtree.
        for(let i=issues.length-1;i>=0;i--){
          if(covered.has(issues[i].nodeId)&&issues[i].code!=='RASTERIZED')issues.splice(i,1);
        }
        const src=sourceNodes.get(target.id);
        const parentWorld=parentWorlds.get(target.id)||IDENTITY;
        const rb=computeRenderBox(src,target,parentWorld);
        const rawBlend=readBlendMode(src,target,issues,'图层');
        target.type='image';
        target.children=[];
        target.fills=[];
        delete target.paths;
        delete target.stroke;
        delete target.effects;
        delete target.text;
        delete target.clipsContent;
        // Rebase immediately to the axis-aligned render bounds so final preflight
        // sees the clean non-skewed, non-mirrored transform (fixes IMAGE_SKEW!).
        target.width=rb.width;
        target.height=rb.height;
        target.transform=multiply(inverse(parentWorld),[1,0,0,1,rb.x,rb.y]);
        target.blendMode=supportedBlend(rawBlend)?rawBlend:'NORMAL';
        rasterFallbackSources.push({
          source:src,
          node:target,
          parentWorld,
          rb,
          reasons:[...reasons],
        });
      }
      maskedContainers.clear();
    }
  }
  // Warn about experimental source styling now; the paste plan describes the
  // target's group substitutions and other adjustments when they are applied.
  const finalPlan=planPhotoshopImport(nodes,experimentalStyles,autoFallback).issues.filter(i=>i.severity==='error'||i.code==='STYLE_EXPERIMENTAL');
  for(const item of finalPlan){
    if(!issues.some(e=>e.nodeId===item.nodeId&&e.code===item.code&&e.severity===item.severity))issues.push(item);
  }
  recordStage('host:export-preflight',{nodes:countNodes(nodes),errors:issues.filter(i=>i.severity==='error').length,images:imageSources.length+rasterFallbackSources.length,fallbacks:rasterFallbackSources.length,...(fallbackCodes.size?{codes:[...fallbackCodes].join(',')}:{})});
  assertNoErrors(issues);
  const safeRemove=(clone:any,source:any)=>{
    if(clone&&clone!==source&&(clone.id==null||clone.id!==source?.id)&&!clone.removed){
      try{clone.remove();}catch{}
    }
  };
  for(const {source,node,backgroundPaint,backgroundPaints,unrounded,world} of imageSources){
    if(shouldCancel?.())throw new OperationCancelled();
    progress(`正在读取图片 ${node.name}`);
    // Prefer direct read-only source.exportAsync() for ordinary visible, unrotated,
    // 100%-opacity image rectangles: it never mutates or clones live canvas nodes
    // AND preserves jsDesign CROP / imageTransform aspect ratios faithfully.
    let clone:any,bytes:Uint8Array|undefined;
    const isPlainRect=source.type==='RECTANGLE'&&!backgroundPaints&&!unrounded;
    const canDirectReadOnly=isPlainRect&&source.visible!==false&&!hasHiddenAncestor(source)&&
      (source.opacity??1)===1&&(!world||isAxisAlignedUnitScale(world))&&typeof source.exportAsync==='function';
    try{
      if(canDirectReadOnly){
        bytes=await source.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
      }else if(backgroundPaint&&typeof host.createRectangle==='function'){
        try{
          clone=host.createRectangle();
          resizeNativeBox(clone,node.width,node.height);
          clone.strokes=[];clone.effects=[];clone.fills=backgroundPaints||[backgroundPaint];
          if(!unrounded){
            for(const key of ['topLeftRadius','topRightRadius','bottomRightRadius','bottomLeftRadius']){
              const radius=source[key]??source.cornerRadius;
              if(typeof radius==='number'&&radius>0)clone[key]=radius;
            }
          }
          clone.relativeTransform=hostMatrix([...IDENTITY]);clone.opacity=1;clone.visible=true;clone.blendMode='NORMAL';
          bytes=await clone.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
        }catch(rectError){
          safeRemove(clone,source);clone=undefined;
          if(typeof source.exportAsync==='function'&&!backgroundPaints){
            bytes=await source.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
          }else throw rectError;
        }
      }else if(typeof source.clone==='function'){
        const candidate=source.clone();
        if(!candidate||candidate===source||(candidate.id!=null&&candidate.id===source.id)){
          // Host returned the original node (e.g. inside a component instance):
          // NEVER mutate or remove it! Export read-only instead.
          if(typeof source.exportAsync!=='function')throw new Error(`无法安全读取图片“${node.name}”。`);
          bytes=await source.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
          if(typeof source.opacity==='number'&&source.opacity>0&&source.opacity<1)node.opacity=1;
        }else{
          clone=candidate;
          if(typeof host.currentPage?.appendChild==='function'&&clone.parent!==host.currentPage){
            try{host.currentPage.appendChild(clone);}catch{}
          }
          clone.relativeTransform=hostMatrix([...IDENTITY]);clone.opacity=1;clone.visible=true;clone.blendMode='NORMAL';
          bytes=await clone.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
        }
      }else if(typeof source.exportAsync==='function'){
        bytes=await source.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
        if(typeof source.opacity==='number'&&source.opacity>0&&source.opacity<1)node.opacity=1;
      }else throw new Error(`无法读取图片“${node.name}”。`);
      if(shouldCancel?.())throw new OperationCancelled();
      if(!bytes||bytes.length<24)throw new Error(`无法读取图片“${node.name}”。`);
      assetBytes+=bytes.length;
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      node.asset=addAsset(assets,{mime:'image/png',data:typeof host.base64Encode==='function'?host.base64Encode(bytes):toBase64(bytes),width:view.getUint32(16),height:view.getUint32(20)});
    }finally{safeRemove(clone,source);}
  }
  for(const {source,node,rb,reasons} of rasterFallbackSources){
    if(shouldCancel?.())throw new OperationCancelled();
    progress(`正在保真转图：${node.name}`);
    let clone:any;
    try{
      let target=source,bakedOpacity=true;
      const sourceVisible=source.visible!==false;
      const hiddenParent=hasHiddenAncestor(source);
      const sourceOpacity=typeof source.opacity==='number'?source.opacity:1;
      if((!sourceVisible||hiddenParent||sourceOpacity===0||typeof source.exportAsync!=='function')&&typeof source.clone==='function'){
        const candidate=source.clone();
        if(candidate&&candidate!==source&&(candidate.id==null||candidate.id!==source.id)){
          clone=candidate;
          if(typeof host.currentPage?.appendChild==='function'&&clone.parent!==host.currentPage){
            try{
              host.currentPage.appendChild(clone);
              if(source.absoluteTransform)clone.relativeTransform=source.absoluteTransform;
            }catch{}
          }
          clone.visible=true;
          clone.opacity=1;
          target=clone;
          bakedOpacity=false;
        }
      }
      if(typeof target.exportAsync!=='function')throw new Error('当前节点不支持导出图片。');
      const bytes:Uint8Array=await target.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
      if(shouldCancel?.())throw new OperationCancelled();
      if(!bytes||bytes.length<24)throw new Error('宿主未返回有效 PNG 数据。');
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      const pngWidth=view.getUint32(16),pngHeight=view.getUint32(20);
      if(!(pngWidth>0&&pngHeight>0))throw new Error('导出的图片尺寸为空。');
      node.width=rb.width;
      node.height=rb.height;
      node.opacity=bakedOpacity?1:sourceOpacity;
      node.visible=sourceVisible;
      assetBytes+=bytes.length;
      node.asset=addAsset(assets,{mime:'image/png',data:typeof host.base64Encode==='function'?host.base64Encode(bytes):toBase64(bytes),width:pngWidth,height:pngHeight});
      issues.push(issue(node,'RASTERIZED',`已自动保真转为透明 PNG（原因：${reasons.join('、')}）。`,'warning'));
    }catch(error){
      if(error instanceof OperationCancelled)throw error;
      issues.push(issue(node,'RASTER_SKIPPED',`保真转图失败（${error instanceof Error?error.message:String(error)}），已跳过此图层以保留其余内容。`,'warning'));
    }finally{safeRemove(clone,source);}
  }
  const pruneUnrendered=(list:BridgeNode[]):BridgeNode[]=>list.filter(n=>n.type!=='image'||!!n.asset).map(n=>{
    if(n.children.length)n.children=pruneUnrendered(n.children);
    return n;
  });
  const finalNodes=rasterFallbackSources.length?pruneUnrendered(nodes):nodes;
  if(!finalNodes.length)throw new Error('所选图层未能生成可复制的数据，请检查源图层。');
  recordStage('host:export-nodes',{nodes:countNodes(finalNodes),assets:Object.keys(assets).length,asset_bytes:assetBytes,fallbacks:rasterFallbackSources.length});
  return validatePackage({format:'relay-design-bridge',version:styleVersion(finalNodes),source:'jsdesign',createdAt:new Date().toISOString(),nodes:finalNodes,assets,issues});
}
function jsPaint(p:Paint):any {
  if(p.type==='solid')return {type:'SOLID',color:{r:p.color.r,g:p.color.g,b:p.color.b},opacity:p.color.a};
  return {type:p.kind==='linear'?'GRADIENT_LINEAR':p.kind==='angular'?'GRADIENT_ANGULAR':'GRADIENT_RADIAL',gradientTransform:hostMatrix(p.transform),gradientStops:p.stops.map(s=>({position:s.position,color:s.color})),opacity:p.opacity};
}
const replacementLosses=new Set([
  'NODE_CREATE_FAILED','RASTER_SKIPPED','RASTER_SCOPE_APPROXIMATED','RASTER_INACTIVE_ADJUSTMENT',
  'PIXEL_REGION_UNREADABLE','PATH_READ_FAILED',
  'BLEND_APPROXIMATED','MASK_ROOT_APPROXIMATED','FRAME_CORNERS_APPROXIMATED','CLIPPING_MASK_APPLY_FAILED',
  'MASK_APPLY_FAILED','EFFECT_APPLY_FAILED','PARAGRAPH_STYLE_APPROXIMATED','TEXT_LAYOUT_APPLY_FAILED',
  'TEXT_DECORATION',
]);

export async function importPackage(host:JsHost,pkg:BridgePackage,progress:(message:string)=>void=()=>{},options:FontOptions={}):Promise<Issue[]> {
  resetLayoutDiagnostics('jsdesign-import');
  const autoFallback=!!options.autoFallback;
  const started=Date.now(),p=validatePackage(pkg),issues=[...p.issues,...styleIssues(p.nodes,options.experimentalStyles??EXPERIMENTAL_STYLES),...jsDesignImportIssues(p.nodes,autoFallback)];assertNoErrors(issues);
  console.info('[Ps Bridge timing] jsDesign validation',{ms:Date.now()-started});
  let hasText=false;walk(p.nodes,n=>{if(n.text?.runs.length)hasText=true;});
  recordStage('host:validation',{ms:Date.now()-started,nodes:countNodes(p.nodes),text:hasText});
  if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
  // Font discovery can depend on a local font service. Image/vector-only imports
  // must not wait for that service, and text imports must report a stalled service.
  async function fontStep<T>(task:()=>Promise<T>,message:string):Promise<T> {
    if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
    progress(message);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([task(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${message}超时。请检查即时设计的字体服务，再重试；尚未创建图层。`)),20000);})]);}
    finally{if(timer!==undefined)clearTimeout(timer);}
  }
  const fontStarted=Date.now(),catalog=options.catalog||fontCatalog(hasText?await fontStep<any[]>(()=>host.listAvailableFontsAsync(),'正在读取可用字体'):[],'jsdesign');
  const plan=planFonts(p.nodes,catalog,options.choices,options.preferences);
  console.info('[Ps Bridge fonts]',{availableCount:catalog.length,requested:plan.mapping.size+plan.prompt.requests.length,unresolved:plan.prompt.requests.map(r=>r.source)});
  recordStage('host:fonts',{available:catalog.length,mapped:plan.mapping.size,unresolved:plan.prompt.requests.length,ms:Date.now()-fontStarted});
  if(plan.prompt.requests.length)throw new FontResolutionRequired(catalog,plan.prompt,plan.issues);
  issues.push(...plan.issues);
  const mapping=new Map([...plan.mapping].map(([key,face])=>[key,face.node]));
  const loaded=new Set<string>();
  for(const entry of plan.mapping.values()){
    const f=entry.node;
    const key=fontIdentity(f);if(loaded.has(key))continue;
    await fontStep(async()=>{
      let failure:unknown;const tried=new Set<string>();
      for(const candidate of [f,...entry.raws]){
        const identity=fontIdentity(candidate);if(tried.has(identity))continue;tried.add(identity);
        try{await host.loadFontAsync(candidate);return;}catch(e){failure=e;}
      }
      throw failure;
    },`正在加载字体 ${f.family} / ${f.style}`);
    loaded.add(key);
  }
  console.info('[Ps Bridge timing] jsDesign fonts',{ms:Date.now()-fontStarted,fonts:loaded.size});
  recordStage('host:font-load',{fonts:loaded.size});
  const createStarted=Date.now();
  const page=host.currentPage,previous=[...page.selection],created:any[]=[];
  // Track every created node, including descendants, so a mid-import failure leaves no orphan.
  const track=(n:any)=>{created.push(n);return n;};
  const imageCache=new Map<string,string>();
  const assign=(node:any,n:BridgeNode,transform=n.transform)=>{
    node.name=n.name;node.opacity=n.opacity;node.visible=n.visible;
    const blend=n.blendMode==='PASS_THROUGH'&&n.type!=='group'?'NORMAL':n.blendMode;
    try{node.blendMode=blend;}catch{
      try{node.blendMode='NORMAL';}catch{}
      issues.push(issue(n,'BLEND_APPROXIMATED',`即时设计未接受混合模式 ${blend}，已改用正常混合。`,'warning'));
    }
    if(n.type!=='group')node.relativeTransform=hostMatrix(transform);
  };
  const reportMinimumSize=(n:BridgeNode)=>{
    issues.push(issue(n,'JSDESIGN_MINIMUM_SIZE','即时设计要求图层的宽高至少为 0.01 像素，已将过小的边长设为 0.01 像素。','warning'));
  };
  function alignText(node:any,n:BridgeNode,parent:any){
    const t=n.text;if(!t)return;
    const chars=t.characters;
    const leadingEmptyLine=/^[ \t]*\n/.test(chars)&&!/\n[ \t]*$/.test(chars);
    // Unified inverse typographic baseline conversion for Photoshop point text:
    // PS exports line 1's exact baseline anchor (tx, ty) in n.transform, completely
    // independent of glyph ink shape (*, ml, 67, superscript 2, etc.).
    if(p.source==='photoshop'&&t.mode==='point'&&!leadingEmptyLine){
      const localW=typeof node.width==='number'&&node.width>0?node.width:0;
      const localH=typeof node.height==='number'&&node.height>0?node.height:0;
      const shiftX=-localW*alignFactor(t.align);
      const shiftY=-baselineOffsetY(t,localH);
      const m=matrix(node.relativeTransform);
      m[4]+=m[0]*shiftX+m[2]*shiftY;
      m[5]+=m[1]*shiftX+m[3]*shiftY;
      node.relativeTransform=hostMatrix(m);
      recordLayout({type:'text',baselineAnchor:true,shift:[shiftX,shiftY],layout:t.layout||t.mode});
      return;
    }
    const source=t.sourceBounds;if(!source)return;
    let target:any;try{target=node.absoluteRenderBounds;}catch{}
    const valid=target&&['x','y','width','height'].every(k=>typeof target[k]==='number'&&Number.isFinite(target[k]));
    if(valid){
      const factor=alignFactor(t.align);
      const dx=source.x+source.width*factor-target.x-target.width*factor;
      let sy=1;
      try{if(node.absoluteTransform){const w=matrix(node.absoluteTransform);sy=Math.hypot(w[2],w[3])||1;}}catch{}
      const boxH=typeof node.height==='number'&&node.height>0?node.height*sy:target.height;
      let dy=source.y-target.y;
      if(leadingEmptyLine){
        // jsDesign collapses a leading empty newline differently from PS; align
        // visible bottom using layout boxH (never renderBounds which adds bottom padding).
        if(boxH>source.height)dy=(source.y+source.height)-(target.y+boxH);
      }else{
        const slack=Math.max(0,boxH-source.height);
        if(slack>0){
          const firstStyle=t.runs[0]?.style;
          const firstSize=firstStyle?.size??12;
          const firstLeading=firstStyle?.leading??firstSize*1.2;
          const halfLeading=Math.max(0,(firstLeading-firstSize*.86)*.5);
          dy=(source.y-Math.min(slack*.5,halfLeading))-target.y;
        }
      }
      const inv=inverse(matrix(parent.absoluteTransform)),a=apply(inv,[dx,dy]),b=apply(inv,[0,0]),m=matrix(node.relativeTransform);
      m[4]+=a[0]-b[0];m[5]+=a[1]-b[1];node.relativeTransform=hostMatrix(m);
      recordLayout({type:'text',source,target:{x:target.x,y:target.y,width:target.width,height:target.height},correction:[dx,dy],layout:t.layout||t.mode});
    }else{
      // No fabricated ascent ratio. For unrotated text, use its source ink box as
      // the provisional top-left and expose the missing read-back in diagnostics.
      const world=matrix(node.absoluteTransform),local=matrix(node.relativeTransform);
      if(Math.abs(world[1])+Math.abs(world[2])<1e-6){const inv=inverse(matrix(parent.absoluteTransform)),p=apply(inv,[source.x,source.y]);local[4]=p[0];local[5]=p[1];node.relativeTransform=hostMatrix(local);}
      if(!issues.some(i=>i.code==='TEXT_POSITION_READBACK'))issues.push(issue(n,'TEXT_POSITION_READBACK','目标宿主未提供文字字形边界，已保留 PS 可见边界作为定位参考；请核对基线。可在使用说明复制布局诊断。','warning'));
      recordLayout({type:'text',source,readback:false,layout:n.text?.layout||n.text?.mode,transform:matrix(node.relativeTransform)});
    }
  }
  function setTextLayout(node:any,n:BridgeNode,key:'textAlignVertical'|'paragraphSpacing'|'paragraphIndent',value:string|number){
    try{node[key]=value;}
    catch{
      if(!issues.some(item=>item.nodeId===n.id&&item.code==='TEXT_LAYOUT_APPLY_FAILED'))
        issues.push(issue(n,'TEXT_LAYOUT_APPLY_FAILED','即时设计未能应用文字的垂直对齐或段落属性，请核对新导入的排版。','warning'));
    }
  }
  let done=0,failedNodeReported=false,lastLeafError:unknown;const total=countNodes(p.nodes);
  async function create(n:BridgeNode,parent:any):Promise<any> {
    if(options.shouldCancel&&options.shouldCancel())throw new OperationCancelled();
    const index=++done;
    const isLeaf=n.type==='vector'||n.type==='text'||n.type==='image';
    const mark=created.length;
    try{
      progress(`正在创建图层 ${index} / ${total}：${n.name}`);
      return await createNode(n,parent);
    }catch(error){
      if(autoFallback&&isLeaf&&!(error instanceof OperationCancelled)){
        lastLeafError=error;
        const partial=created.splice(mark);
        for(const orphan of [...partial].reverse())try{if(!orphan.removed)orphan.remove();}catch{}
        issues.push(issue(n,'NODE_CREATE_FAILED',`图层“${n.name}”在即时设计中创建失败（${error instanceof Error?error.message:String(error)}），已跳过以保留其余图层。`,'warning'));
        return undefined;
      }
      if(!failedNodeReported&&!(error instanceof OperationCancelled)){
        failedNodeReported=true;
        recordStage(`host:create-${n.type}-failed`,{count:index,width:n.width,height:n.height});
      }
      throw error;
    }
  }
  async function createNode(n:BridgeNode,parent:any):Promise<any> {
    const undersized=belowNativeMinimum(n.width,n.height);
    let node:any,transform=n.transform;
    if(n.type==='group') {
      // Use a transparent frame while children are assembled, then convert to a real GROUP.
      const staging=track(host.createFrame());staging.fills=[];staging.clipsContent=false;parent.appendChild(staging);resizeNativeBox(staging,n.width,n.height);staging.relativeTransform=hostMatrix(n.transform);
      for(const c of n.children)await create(c,staging);
      if(!staging.children.length) {
        node=staging;
        issues.push(issue(n,'EMPTY_GROUP','空编组以透明容器保留。','warning'));
        if(undersized)reportMinimumSize(n);
      }
      else {node=track(host.group([...staging.children],parent));staging.remove();}
    } else if(n.type==='frame') {
      node=track(host.createFrame());parent.appendChild(node);node.fills=n.fills.map(jsPaint);node.clipsContent=n.clipsContent??true;
      resizeNativeBox(node,n.width,n.height);assign(node,n);
      if(undersized)reportMinimumSize(n);
      for(const c of n.children)await create(c,node);
    } else if(n.type==='text') {
      node=track(host.createText());parent.appendChild(node);const t=n.text!;
      if(t.runs.length)node.fontName=mapping.get(fontIdentity(t.runs[0].style));
      node.characters=t.characters;
      node.textAlignHorizontal=({left:'LEFT',center:'CENTER',right:'RIGHT',justify:'JUSTIFIED'} as const)[t.align];
      if(t.vAlign)setTextLayout(node,n,'textAlignVertical',({top:'TOP',center:'CENTER',bottom:'BOTTOM'} as const)[t.vAlign]);
      if(t.paragraphSpacing)setTextLayout(node,n,'paragraphSpacing',t.paragraphSpacing);
      if(t.paragraphIndent)setTextLayout(node,n,'paragraphIndent',t.paragraphIndent);
      if(t.characters.length){
        for(const r of t.runs){const s=r.style;node.setRangeFontName(r.from,r.to,mapping.get(fontIdentity(s)));node.setRangeFontSize(r.from,r.to,s.size);node.setRangeFills(r.from,r.to,[jsPaint({type:'solid',color:s.color})]);node.setRangeLetterSpacing(r.from,r.to,{unit:'PERCENT',value:s.tracking/10});node.setRangeLineHeight(r.from,r.to,s.leading===null?{unit:'AUTO'}:{unit:'PIXELS',value:s.leading});node.setRangeTextDecoration(r.from,r.to,s.underline?'UNDERLINE':s.strike?'STRIKETHROUGH':'NONE');}
      }
      const layout=t.layout||(t.mode==='point'?'auto-width':'fixed');
      if(layout!=='auto-width'){
        resizeNativeBox(node,n.width,n.height);
        if(undersized&&(layout==='fixed'||n.width<MIN_NATIVE_SIZE))reportMinimumSize(n);
      }
      // Set this last: native resize and range changes can reset auto sizing.
      node.textAutoResize=layout==='auto-width'?'WIDTH_AND_HEIGHT':layout==='auto-height'?'HEIGHT':'NONE';
    } else if(n.type==='vector') {
      node=track(host.createVector());parent.appendChild(node);
      const before=undersized?matrix(node.relativeTransform):undefined;
      node.vectorPaths=n.paths!.map(path=>({data:path.d,windingRule:path.winding==='evenodd'?'EVENODD':'NONZERO'}));
      if(before){
        // The host may move the origin to fit the path's own bounds. Keep
        // that local offset when placing the original vertices on the page.
        transform=multiply(n.transform,multiply(inverse(before),matrix(node.relativeTransform)));
      }
      node.fills=n.fills.map(jsPaint);
      if(n.stroke){node.strokes=[jsPaint(n.stroke.paint)];node.strokeWeight=n.stroke.width;node.strokeAlign=n.stroke.align.toUpperCase();node.strokeCap=n.stroke.cap==='butt'?'NONE':n.stroke.cap.toUpperCase();node.strokeJoin=n.stroke.join.toUpperCase();node.dashPattern=n.stroke.dash;}else node.strokes=[];
      // A vector path can have zero or subpixel extent. Resizing its host box
      // to the minimum would stretch the vertices on that axis.
      if(!undersized)resizeNativeBox(node,n.width,n.height);
    } else {
      node=track(host.createRectangle());parent.appendChild(node);node.strokes=[];
      if(!imageCache.has(n.asset!)){
        progress(`正在解析图片：${n.name}`);
        const decodeStarted=Date.now(),data=p.assets[n.asset!].data;
        const bytes=typeof host.base64Decode==='function'?host.base64Decode(data):fromBase64(data);
        console.info('[Ps Bridge timing] jsDesign image decode',{ms:Date.now()-decodeStarted,bytes:bytes.length});
        recordStage('host:image-decode',{ms:Date.now()-decodeStarted,bytes:bytes.length,pixels:p.assets[n.asset!].width*p.assets[n.asset!].height});
        progress(`正在创建图片素材：${n.name}`);const imageStarted=Date.now();
        imageCache.set(n.asset!,host.createImage(bytes).hash);
        console.info('[Ps Bridge timing] jsDesign image create',{ms:Date.now()-imageStarted,bytes:bytes.length});
      }
      node.fills=[{type:'IMAGE',imageHash:imageCache.get(n.asset!),scaleMode:'FILL'}];
      resizeNativeBox(node,n.width,n.height);
      if(undersized)reportMinimumSize(n);
    }
    if(n.type!=='frame')assign(node,n,transform);
    if(n.isMask)try{
      node.isMask=true;
      if(node.isMask!==true)throw new Error('蒙版未生效。');
    }catch{issues.push(issue(n,'MASK_APPLY_FAILED','即时设计未能应用此蒙版，请核对新导入的遮罩范围。','warning'));}
    if(n.type==='text'){
      alignText(node,n,parent);
      const t=n.text!;
      if(t.gradient){
        const world=matrix(node.absoluteTransform);
        const gradient=t.sourceBounds?rebaseGradient(t.gradient,t.sourceBounds,{x:world[4],y:world[5],width:node.width,height:node.height}):t.gradient;
        node.fills=[jsPaint(gradient)];
      }
    }
    if(n.effects?.length){
      try{node.effects=n.effects.map(e=>({type:e.type==='drop-shadow'?'DROP_SHADOW':'INNER_SHADOW',color:e.color,offset:{x:e.offset[0],y:e.offset[1]},radius:e.radius,spread:e.spread,blendMode:e.blendMode,visible:e.visible,...(e.type==='drop-shadow'?{showShadowBehindNode:false}:{})}));}
      catch{if(autoFallback)issues.push(issue(n,'EFFECT_APPLY_FAILED','即时设计未能应用此图层的阴影效果，已保留图层主体。','warning'));else throw new Error(`无法设置“${n.name}”的阴影效果。`);}
    }
    recordLayout({type:n.type,sourceTransform:n.transform,targetTransform:matrix(node.relativeTransform),sourceSize:[n.width,n.height],targetSize:[node.width,node.height]});return node;
  }
  const selectionBoards=new Map<string,string>();
  for(const canvas of p.sourceCanvases??[])if(canvas.bridgeId)
    for(const id of canvas.nodeIds)selectionBoards.set(id,canvas.bridgeId);
  const incomingIds=new Map<string,number>();
  for(const n of p.nodes)for(const id of new Set([n.bridgeId,selectionBoards.get(n.id)]))
    if(id)incomingIds.set(id,(incomingIds.get(id)??0)+1);
  const pasted:{bridgeNode:BridgeNode;newNode:any}[]=[];
  const newRoots=new Set<any>();
  const matchesById=()=>{
    const matches=new Map<string,any[]>();
    if(incomingIds.size&&Array.isArray(page.children)){
      for(const child of page.children){
        if(!child||newRoots.has(child))continue;
        try{
          if(child.removed||typeof child.getPluginData!=='function')continue;
          const id=child.getPluginData(BRIDGE_ID_KEY);
          if(!incomingIds.has(id))continue;
          if(!matches.has(id))matches.set(id,[]);
          matches.get(id)!.push(child);
        }catch{}
      }
    }
    return matches;
  };
  const skippedReplacement=(n:BridgeNode,message:string)=>issues.push(issue(n,'REPLACE_IN_PLACE_SKIPPED',message,'warning'));
  const stillOnPage=()=>host.currentPage===page||(page.id!=null&&host.currentPage?.id===page.id);
  const readTransform=(node:any):Matrix=>{
    const raw=node.relativeTransform;
    if(!raw)throw new Error('无法读取画板位置。');
    const result=matrix(raw);
    if(!result.every(Number.isFinite))throw new Error('无法读取画板位置。');
    return result;
  };
  const samePosition=(a:Matrix,b:Matrix)=>Math.abs(a[4]-b[4])<.001&&Math.abs(a[5]-b[5])<.001;
  const stamp=(node:any,id:string)=>{
    node.setPluginData(BRIDGE_ID_KEY,id);
    if(node.getPluginData(BRIDGE_ID_KEY)!==id)throw new Error('无法确认新画板的同源标记。');
  };
  const clearStamp=(node:any)=>{try{node.setPluginData(BRIDGE_ID_KEY,'');}catch{}};
  type Replacement={bridgeNode:BridgeNode;newNode:any;oldNode:any;id:string;origin:Matrix;index:number;oldPosition:Matrix};
  const replacements:Replacement[]=[];
  function restorePlacement(entry:Replacement){
    clearStamp(entry.newNode);
    try{
      if(page.children.indexOf(entry.newNode)!==entry.index)page.insertChild(entry.index,entry.newNode);
    }catch{}
    try{entry.newNode.relativeTransform=hostMatrix(entry.origin);}catch{}
  }
  function placementIsValid(entry:Replacement){
    const list=page.children;
    const newIndex=list.indexOf(entry.newNode);
    if(newIndex<0||list[newIndex+1]!==entry.oldNode||entry.oldNode.removed||entry.newNode.removed)return false;
    const target=readTransform(entry.newNode);
    return samePosition(readTransform(entry.oldNode),entry.oldPosition)&&samePosition(target,entry.oldPosition)&&
      target.slice(0,4).every((value,i)=>Math.abs(value-entry.origin[i])<.001);
  }
  let roots:any[]=[];
  try {
    for(const n of p.nodes){
      const made=await create(n,page);
      pasted.push({bridgeNode:n,newNode:made});
      if(made&&!made.removed)newRoots.add(made);
    }
    roots=[...newRoots];
    if(!roots.length&&lastLeafError)throw lastLeafError;
    if(options.shouldCancel?.())throw new OperationCancelled();
    if(!stillOnPage())throw new Error('粘贴期间活动页面已变化，请重新粘贴。');

    if(incomingIds.size||options.replaceExisting&&p.source==='photoshop'){
      const rootForNode=new Map<string,string>();
      for(const root of p.nodes)walk([root],node=>rootForNode.set(node.id,root.id));
      function hasLosses(entries:Issue[],blockUnassigned:boolean){
        const incompleteRoots=new Set<string>();
        let missingOwner=false;
        for(const {code,nodeId} of entries)if(replacementLosses.has(code)){
          const rootId=rootForNode.get(nodeId);
          if(rootId)incompleteRoots.add(rootId);
          else if(blockUnassigned)missingOwner=true;
        }
        return (rootId:string)=>missingOwner||incompleteRoots.has(rootId);
      }
      // The PS producer accounts for omitted nodes in each board's provenance.
      // Their IDs may be absent from the package, so do not charge another
      // complete board for an omission that cannot be assigned to its tree.
      const sourceHasLoss=hasLosses(p.issues,false),targetHasLoss=hasLosses(issues.slice(p.issues.length),true);
      const existing=matchesById(),reportedSelections=new Set<string>();
      for(const {bridgeNode:n,newNode:made} of pasted){
        const id=n.bridgeId;
        const selectionId=selectionBoards.get(n.id);
        const origin=n.sourceProvenance;
        const selectedPortion=p.source==='photoshop'&&(origin?.scope==='selection'||selectionId!==undefined||!origin&&n.type!=='frame');
        const sourceIncomplete=p.source==='photoshop'&&origin?.scope==='whole-artboard'&&(origin.completeness==='partial'||sourceHasLoss(n.id));
        const matches=id?existing.get(id)??[]:[];
        if(options.replaceExisting&&selectionId&&selectionId!==id&&existing.has(selectionId)&&!reportedSelections.has(selectionId)){
          reportedSelections.add(selectionId);
          skippedReplacement(n,'仅复制了部分图层，已保留原画板并另行粘贴。');
        }
        if(!id)continue;
        let reason:string|undefined;
        if(selectedPortion)
          reason='仅复制了部分图层，已保留原画板并另行粘贴。';
        else if(p.source!=='photoshop'||origin?.scope!=='whole-artboard'||origin.completeness==='unknown')
          reason='无法确认来自完整画板，已保留原画板并另行粘贴。';
        else if(sourceIncomplete)
          reason='源画板有未复制的内容，已保留原画板并另行粘贴。';
        else if(n.type!=='frame'||!newRoots.has(made)||made.type!=='FRAME'||targetHasLoss(n.id))
          reason='新画板有内容未能完整导入，已保留原画板并另行粘贴。';
        const uniqueIncoming=incomingIds.get(id)===1;
        if(!matches.length){
          if(!reason&&uniqueIncoming&&Array.isArray(page.children))try{stamp(made,id);}catch{clearStamp(made);}
          continue;
        }
        if(!options.replaceExisting)continue;
        if(reason){
          skippedReplacement(n,reason);
          continue;
        }
        if(!uniqueIncoming||matches.length!==1||matches[0].type!=='FRAME'){
          skippedReplacement(n,'无法匹配唯一原画板，已另行粘贴。');
          continue;
        }

        const oldNode=matches[0];
        let entry:Replacement|undefined;
        try{
          entry={bridgeNode:n,newNode:made,oldNode,id,origin:readTransform(made),index:page.children.indexOf(made),oldPosition:readTransform(oldNode)};
          const oldIndex=page.children.indexOf(oldNode);
          if(entry.index<0||oldIndex<0||typeof page.insertChild!=='function')throw new Error('无法确定画板层级。');
          const aligned:Matrix=[...entry.origin];
          aligned[4]=entry.oldPosition[4];aligned[5]=entry.oldPosition[5];
          made.relativeTransform=hostMatrix(aligned);
          page.insertChild(oldIndex,made);
          if(!placementIsValid(entry))throw new Error('无法确认画板的位置或层级。');
          stamp(made,id);
          replacements.push(entry);
        }catch{
          if(entry)restorePlacement(entry);
          skippedReplacement(n,'无法确认新画板位置或层级，已保留原画板。');
        }
      }
    }
    page.selection=roots;
    await host.viewport.scrollAndZoomIntoView(roots);
    if(options.shouldCancel?.())throw new OperationCancelled();
    if(!stillOnPage())throw new Error('粘贴期间活动页面已变化，请重新粘贴。');
    if(!replacements.length)await host.commitUndo?.();
  }catch(error){
    // Cleanup must not mask the original failure or stop halfway when one
    // host object refuses to be removed.
    let removed=0;
    for(const n of [...created].reverse())try{if(!n.removed){n.remove();removed++;}}catch{}
    try{page.selection=previous.filter(n=>!n.removed);}catch{}
    recordStage('host:rollback',{removed});throw error;
  }

  // From here on a source frame may already have been removed. Preserve its
  // complete replacement even if the host throws while finishing the import.
  if(replacements.length){
    for(const entry of replacements){
      const {bridgeNode,oldNode,newNode,id}=entry;
      try{
        const current=matchesById().get(id);
        if(!stillOnPage()||current?.length!==1||current[0]!==oldNode||
          newNode.getPluginData(BRIDGE_ID_KEY)!==id||!placementIsValid(entry)){
          throw new Error('原画板或新画板的位置、层级已变化。');
        }
      }catch{
        restorePlacement(entry);
        skippedReplacement(bridgeNode,'确认替换时画板的同源标记、位置或层级已变化，已保留新导入的内容。');
        continue;
      }
      try{await oldNode.remove();}catch{}
      try{
        if(!page.children.includes(oldNode)){
          issues.push(issue(bridgeNode,'REPLACED_IN_PLACE','已原地替换同源画板。','warning'));
          continue;
        }
        restorePlacement(entry);
      }catch{}
      skippedReplacement(bridgeNode,'未能确认旧画板已移除，已保留新导入的内容。');
    }
    try{await host.commitUndo?.();}
    catch{
      issues.push(issue(replacements[0].bridgeNode,'IMPORT_FINALIZATION_FAILED','即时设计未能完成撤销记录，已保留新导入的内容。','warning'));
    }
  }
  console.info('[Ps Bridge timing] jsDesign create',{ms:Date.now()-createStarted,nodes:total,images:imageCache.size});
  recordStage('host:create',{ms:Date.now()-createStarted,nodes:created.length,images:imageCache.size});return issues;
}
