import type { BridgeNode, Color, Matrix, Paint, Stroke, TextData } from '../shared/model';
import { gradientGeometry, photoshopGradientSpan, planGradientStops, PS_GRADIENT_STEPS } from './styles';
import { fontIdentity } from '../shared/fonts';
import { canonicalText } from '../shared/text';

export const px=(value:number)=>({_unit:'pixelsUnit',_value:value});
export const percent=(value:number)=>({_unit:'percentUnit',_value:value});
export const rgb=(c:Color)=>({_obj:'RGBColor',red:c.r*255,green:c.g*255,blue:c.b*255});
export function nativeGradient(p:Extract<Paint,{type:'gradient'}>,width:number,height:number):any {
  const {angle,length,cx,cy}=gradientGeometry(p,width,height);
  const {stops}=planGradientStops(p.stops);
  const nativeLength=photoshopGradientSpan(p.kind,width,height,angle);
  return {_obj:'gradientLayer',angle:{_unit:'angleUnit',_value:angle},type:{_enum:'gradientType',_value:p.kind==='angular'?'angle':p.kind},scale:percent(length/nativeLength*100),align:true,reverse:false,dither:false,gradientsInterpolationMethod:{_enum:'gradientInterpolationMethodType',_value:'classic'},
    offset:{_obj:'paint',horizontal:percent((cx-.5)*100),vertical:percent((cy-.5)*100)},
    gradient:{_obj:'gradientClassEvent',name:'Ps Bridge',gradientForm:{_enum:'gradientForm',_value:'customStops'},interfaceIconFrameDimmed:PS_GRADIENT_STEPS,
      colors:stops.map(s=>({_obj:'colorStop',color:rgb(s.color),type:{_enum:'colorStopType',_value:'userStop'},location:s.location,midpoint:50})),
      transparency:stops.map(s=>({_obj:'transferSpec',opacity:percent(s.color.a*p.opacity*100),location:s.location,midpoint:50}))}};
}
export function nativeGradientOverlay(p:Extract<Paint,{type:'gradient'}>,width:number,height:number):any {
  return {...nativeGradient(p,width,height),_obj:'gradientFill',enabled:true,present:true,showInDialog:true,mode:{_enum:'blendMode',_value:'normal'},opacity:percent(100)};
}
export function nativeFill(p:Paint|undefined,width:number,height:number):any {
  if(!p||p.type==='solid')return {_obj:'solidColorLayer',color:rgb(p?.type==='solid'?p.color:{r:0,g:0,b:0,a:1})};
  return nativeGradient(p,width,height);
}
export function nativeStroke(s:Stroke|undefined,width=1,height=1):any {
  if(!s)return {_obj:'strokeStyle',strokeEnabled:false,fillEnabled:true};
  return {_obj:'strokeStyle',strokeStyleVersion:2,strokeEnabled:true,fillEnabled:true,strokeStyleLineWidth:px(s.width),strokeStyleLineDashOffset:px(0),
    strokeStyleLineCapType:{_enum:'strokeStyleLineCapType',_value:({butt:'strokeStyleButtCap',round:'strokeStyleRoundCap',square:'strokeStyleSquareCap'} as const)[s.cap]},
    strokeStyleLineJoinType:{_enum:'strokeStyleLineJoinType',_value:({miter:'strokeStyleMiterJoin',round:'strokeStyleRoundJoin',bevel:'strokeStyleBevelJoin'} as const)[s.join]},
    strokeStyleLineAlignment:{_enum:'strokeStyleLineAlignment',_value:({inside:'strokeStyleAlignInside',center:'strokeStyleAlignCenter',outside:'strokeStyleAlignOutside'} as const)[s.align]},
    strokeStyleMiterLimit:100,strokeStyleScaleLock:false,strokeStyleStrokeAdjust:false,
    strokeStyleLineDashSet:s.dash.map(v=>({_unit:'noneUnit',_value:v/Math.max(s.width,.001)})),
    strokeStyleOpacity:percent(s.paint.type==='solid'?s.paint.color.a*100:100),
    strokeStyleContent:nativeFill(s.paint,width,height)};
}

// jsDesign text boxes can themselves be scaled (the world matrix carries the
// scale, while the run font size stays in design units). Photoshop keeps the
// text editable if we apply that scale to the font size and box, and use only
// the rotation/translation part for textKey.transform. Non-uniform scale and
// shear cannot be represented by a single font size; callers must reject them.
export function textMetrics(transform:Matrix){
  const sx=Math.hypot(transform[0],transform[1]),sy=Math.hypot(transform[2],transform[3]);
  const det=transform[0]*transform[3]-transform[1]*transform[2];
  const shear=Math.abs(transform[0]*transform[2]+transform[1]*transform[3]);
  const uniform=Number.isFinite(sx)&&Number.isFinite(sy)&&sx>1e-9&&sy>1e-9&&det>0
    &&Math.abs(sx-sy)<=Math.max(sx,sy)*1e-4&&shear<=Math.max(1e-9,sx*sy)*1e-5;
  return {sx,sy,uniform,transform:[transform[0]/(sx||1),transform[1]/(sx||1),transform[2]/(sy||1),transform[3]/(sy||1),transform[4],transform[5]] as Matrix};
}
export function scaleText(text:TextData,scale:number):TextData {
  return {
    ...text,
    ...(text.paragraphSpacing?{paragraphSpacing:text.paragraphSpacing*scale}:{}),
    ...(text.paragraphIndent?{paragraphIndent:text.paragraphIndent*scale}:{}),
    runs:text.runs.map(run=>({...run,style:{...run.style,size:run.style.size*scale,leading:run.style.leading===null?null:run.style.leading*scale}})),
  };
}
// Photoshop may include an end-of-text style outside the editable content.
// Use the same clamped, canonical ranges for style checks and bridge runs.
export function* textStyleRanges(t:any,canonical=canonicalText(String(t.textKey??''))){
  const offset=(v:any)=>canonical.offset(typeof v==='number'?v:v?._value??0);
  let cursor=0;
  for(const range of t.textStyleRange??[]){
    const from=Math.max(cursor,offset(range.from)),to=offset(range.to);
    if(!(to>from))continue;
    yield {from,to,style:range.textStyle??{}};
    cursor=to;
  }
}

export function textDescriptor(text:TextData,transform:Matrix,width:number,height:number,fonts:Map<string,string>,options?:{omitParagraphExtras?:boolean}):any {
  const styleRanges:any[]=[];
  let prevKey='';
  for(const r of text.runs){
    const fontPostScriptName=fonts.get(fontIdentity(r.style))||r.style.postScriptName;
    const tracking=Math.round(r.style.tracking);
    const key=JSON.stringify([fontPostScriptName??'',r.style.size,r.style.color,tracking,r.style.leading,r.style.underline,r.style.strike]);
    // Coalesce adjacent identical runs (e.g. jsDesign range recovery splits per-char)
    // so Photoshop preserves native kerning & ligatures within each font span.
    const prev=styleRanges[styleRanges.length-1];
    if(prev&&prev.to===r.from&&key===prevKey){
      prev.to=r.to;
      continue;
    }
    prevKey=key;
    styleRanges.push({_obj:'textStyleRange',from:r.from,to:r.to,textStyle:{_obj:'textStyle',fontPostScriptName,
      // Photoshop reads fractional tracking as ems, but integers as thousandths of an em.
      size:px(r.style.size),color:rgb(r.style.color),tracking,autoLeading:r.style.leading===null,
      ...(r.style.leading===null?{}:{leading:px(r.style.leading)}),
      underline:{_enum:'underline',_value:r.style.underline?'underlineOnLeftInVertical':'underlineOff'},
      strikethrough:{_enum:'strikethrough',_value:r.style.strike?'strikethroughOnXHeight':'strikethroughOff'}}});
  }
  const omitExtras=!!options?.omitParagraphExtras;
  return {_obj:'textLayer',textKey:text.characters.replace(/\n/g,'\r'),textClickPoint:{_obj:'paint',horizontal:percent(0),vertical:percent(0)},
    transform:{_obj:'transform',xx:transform[0],xy:transform[2],yx:transform[1],yy:transform[3],tx:transform[4],ty:transform[5]},
    textShape:[{_obj:'textShape',char:{_enum:'char',_value:text.mode==='box'?'box':'paint'},orientation:{_enum:'orientation',_value:'horizontal'},
      ...(text.mode==='box'?{bounds:{_obj:'classFloatRect',top:px(0),left:px(0),bottom:px(height),right:px(width)}}:{})}],
    textStyleRange:styleRanges,
    paragraphStyleRange:[{_obj:'paragraphStyleRange',from:0,to:text.characters.length,paragraphStyle:{_obj:'paragraphStyle',align:{_enum:'alignmentType',_value:({left:'left',center:'center',right:'right',justify:'justifyAll'} as const)[text.align]},...(!omitExtras&&text.paragraphSpacing?{spaceAfter:px(text.paragraphSpacing)}:{}),...(!omitExtras&&text.paragraphIndent?{firstLineIndent:px(text.paragraphIndent)}:{})}}]};
}
export function layerProperties(n:BridgeNode):any {
  return {_obj:'layer',name:n.name,opacity:percent(n.opacity*100),mode:{_enum:'blendMode',_value:blendToPs(n.blendMode)}};
}
const blends:Record<string,string>={NORMAL:'normal',PASS_THROUGH:'passThrough',MULTIPLY:'multiply',SCREEN:'screen',OVERLAY:'overlay',DARKEN:'darken',LIGHTEN:'lighten',COLOR_DODGE:'colorDodge',COLOR_BURN:'colorBurn',LINEAR_DODGE:'linearDodge',LINEAR_BURN:'linearBurn',SOFT_LIGHT:'softLight',HARD_LIGHT:'hardLight',DIFFERENCE:'difference',EXCLUSION:'exclusion',HUE:'hue',SATURATION:'saturation',COLOR:'color',LUMINOSITY:'luminosity'};
export const blendToPs=(s:string)=>blends[s]||'normal';
export const blendFromPs=(s:string)=>Object.keys(blends).find(k=>blends[k]===s)||'NORMAL';
export const supportedBlend=(s:string)=>s in blends;
