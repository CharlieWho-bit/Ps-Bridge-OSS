import type { Color,Paint,Matrix,Shadow } from '../shared/model';
import { inverse,apply } from '../shared/geometry';
import { blendFromPs,blendToPs,supportedBlend } from './descriptors';
type Gradient=Extract<Paint,{type:'gradient'}>;
const value=(v:any,f=0):number=>typeof v==='number'?v:typeof v?._value==='number'?v._value:f;
const enumOf=(v:any,f='')=>v?._value??v??f;
const rgb=(raw:any)=>{const c=raw?{...raw,green:raw.green??raw.grain}:raw;if(!c||!['red','green','blue'].every(k=>Number.isFinite(value(c[k],NaN))))throw new Error('渐变／阴影仅支持 RGB 颜色。');return {r:value(c.red)/255,g:value(c.green)/255,b:value(c.blue)/255,a:1};};
const unit=(n:number)=>({_unit:'percentUnit',_value:n});
// The full descriptor uses percent units. Some property reads use 0–255.
export function fillOpacityOf(raw:any):number{
  const opacity=value(raw,255);
  return raw?._unit==='percentUnit'?opacity/100*255:opacity;
}
export function visibleLayerEffects(d:any){
  return enumOf(d.layerFXVisible)!==false&&enumOf(d.layerEffects?.masterFXSwitch)!==false?d.layerEffects:undefined;
}
export function activeLayerEffects(fx:any):[string,any][]{
  if(!fx||enumOf(fx.masterFXSwitch)===false)return [];
  return Object.entries(fx).flatMap(([key,entries])=>
    key==='scale'?[]:(Array.isArray(entries)?entries:[entries])
      .filter(e=>e&&typeof e==='object'&&enumOf(e.enabled)!==false&&enumOf(e.present)!==false)
      .map(e=>[key,e] as [string,any]));
}
const colorOverlayKeys=new Set(['colorOverlay','colorOverlayMulti','solidFill','solidFillMulti']);
export const isColorOverlayEffect=(key:string)=>colorOverlayKeys.has(key);
export const PS_GRADIENT_STEPS=4096;
export function photoshopGradientSpan(kind:Gradient['kind'],width:number,height:number,angleDegrees:number):number {
  const radians=angleDegrees*Math.PI/180;
  const dx=Math.abs(Math.cos(radians)),dy=Math.abs(Math.sin(radians));
  // A PS linear gradient at 100% runs between the two edges hit by its
  // centre line. The corner projection is longer on oblique rectangles.
  if(kind==='linear')return Math.min(width/dx,height/dy);
  return width*dx+height*dy;
}
export function planGradientStops(stops:Gradient['stops']){
  const ordered=stops.map((stop,index)=>({stop,index}))
    .sort((a,b)=>a.stop.position-b.stop.position||a.index-b.index);
  let previous=-1,adjusted=false;
  const placed=ordered.map(({stop,index},i)=>{
    const rounded=Math.round(stop.position*PS_GRADIENT_STEPS);
    // Reserve a slot for every remaining stop, including collisions at 100%.
    const lastSlot=PS_GRADIENT_STEPS-(ordered.length-i-1);
    const location=Math.min(lastSlot,Math.max(rounded,previous+1));
    previous=location;
    if(location!==rounded||index!==i)adjusted=true;
    return {color:stop.color,location};
  });
  return {stops:placed,adjusted};
}
export function gradientGeometry(p:Gradient,width:number,height:number){
  if(p.kind==='linear'){
    const nx=p.transform[0]/width,ny=p.transform[2]/height,norm=Math.hypot(nx,ny);if(norm<1e-9)throw new Error('渐变轴长度无效。');
    const length=1/norm,theta=Math.atan2(ny,nx),center=(.5-p.transform[0]/2-p.transform[2]/2-p.transform[4])/norm;
    return {angle:-theta*180/Math.PI,length,cx:.5+center*Math.cos(theta)/width,cy:.5+center*Math.sin(theta)/height};
  }
  const inv=inverse(p.transform),a=apply(inv,[0,.5]),b=apply(inv,[1,.5]),c=apply(inv,[.5,0]),d=apply(inv,[.5,1]);
  const x=[(b[0]-a[0])*width,(b[1]-a[1])*height],y=[(d[0]-c[0])*width,(d[1]-c[1])*height],length=Math.hypot(...x);
  if(length<1e-9||Math.abs(Math.hypot(...y)-length)>length*1e-5||Math.abs(x[0]*y[0]+x[1]*y[1])>length*length*1e-5||x[0]*y[1]-x[1]*y[0]<=0)throw new Error('椭圆、斜切或镜像的径向／角度渐变尚不能等价映射。');
  const center=apply(inv,[.5,.5]);return {angle:-Math.atan2(x[1],x[0])*180/Math.PI,length,cx:center[0],cy:center[1]};
}
export function readGradient(d:any,width:number,height:number,opacity=1,options?:{tolerant?:boolean}):Gradient{
  const kind=enumOf(d.type);if(!['linear','radial','angle'].includes(kind))throw new Error(`暂不支持 PS 渐变类型 ${kind}。`);
  if(d.align===false)throw new Error('未与图层对齐的渐变需要文档锚点，暂不转换。');
  const method=enumOf(d.gradientsInterpolationMethod??d.gradientInterpolationMethod,'classic');
  if(!['classic','Gcls'].includes(method)&&!options?.tolerant)throw new Error(`渐变插值 ${method} 尚不能等价映射。`);
  if(d.dither&&!options?.tolerant)throw new Error('开启仿色的渐变暂不转换，请先关闭仿色。');
  const grad=d.gradient;if(!grad||enumOf(grad.gradientForm)!=='customStops')throw new Error('噪声／未知渐变暂不转换。');
  if(value(grad.interfaceIconFrameDimmed,PS_GRADIENT_STEPS)!==PS_GRADIENT_STEPS)throw new Error('非默认渐变平滑度暂不转换。');
  const colors=(grad.colors||[]).map((s:any)=>({pos:value(s.location)/PS_GRADIENT_STEPS,color:rgb(s.color),mid:value(s.midpoint,50)}));
  const alpha=(grad.transparency||[]).map((s:any)=>({pos:value(s.location)/PS_GRADIENT_STEPS,a:value(s.opacity,100)/100,mid:value(s.midpoint,50)}));
  for(const list of [colors,alpha])if(list.some((s:any,i:number)=>s.mid!==50||s.pos<0||s.pos>1||(i>0&&s.pos<=list[i-1].pos)))throw new Error('非默认中点、重合或逆序色标暂不转换。');
  if(colors.length<2||!alpha.length)throw new Error('渐变缺少颜色或透明度色标。');
  const sample=(list:any[],p:number,property:string)=>{if(p<=list[0].pos)return list[0][property];const last=list[list.length-1];if(p>=last.pos)return last[property];const i=list.findIndex(s=>s.pos>=p),a=list[i-1],b=list[i],t=(p-a.pos)/(b.pos-a.pos);return property==='a'?a.a+(b.a-a.a)*t:{r:a.color.r+(b.color.r-a.color.r)*t,g:a.color.g+(b.color.g-a.color.g)*t,b:a.color.b+(b.color.b-a.color.b)*t,a:1};};
  const positions=[...new Set<number>([...colors,...alpha].map(s=>s.pos))].sort((a,b)=>a-b);
  const stops=positions.map(position=>({position:d.reverse?1-position:position,color:{...sample(colors,position,'color'),a:sample(alpha,position,'a')}})).sort((a,b)=>a.position-b.position);
  if(stops.length>128)throw new Error('合并后的渐变色标超过 128 项。');
  const angle=value(d.angle),theta=-angle*Math.PI/180;
  const paintKind=kind==='angle'?'angular':kind;
  const length=photoshopGradientSpan(paintKind,width,height,angle)*value(d.scale,100)/100;
  if(length<=0)throw new Error('渐变缩放为零。');
  const cx=.5+value(d.offset?.horizontal)/100,cy=.5+value(d.offset?.vertical)/100;
  const transform:Matrix=inverse([Math.cos(theta)*length/width,Math.sin(theta)*length/height,-Math.sin(theta)*length/width,Math.cos(theta)*length/height,cx-(Math.cos(theta)-Math.sin(theta))*length/width/2,cy-(Math.sin(theta)+Math.cos(theta))*length/height/2]);
  return {type:'gradient',kind:paintKind,transform,stops,opacity};
}
// Read the subset of overlays that can be expressed as a single solid paint.
export function readColorOverlay(fx:any):Color|undefined{
  const entries=activeLayerEffects(fx).filter(([key])=>isColorOverlayEffect(key));
  if(!entries.length)return;
  if(entries.length>1)throw new Error('多重颜色叠加需按 Photoshop 的图层效果顺序合成。');
  const [,overlay]=entries[0];
  if(value(overlay.opacity,100)!==100)throw new Error('颜色叠加仅支持 100% 不透明度，请先改回 100% 或移除该样式。');
  if(enumOf(overlay.mode??overlay.blendMode,'normal')!=='normal')throw new Error('颜色叠加仅支持正常混合模式，请先改为正常。');
  const color=rgb(overlay.color);
  if([color.r,color.g,color.b].some(channel=>channel<0||channel>1))throw new Error('颜色叠加超出可编辑 RGB 颜色范围。');
  return color;
}
export function readGradientOverlay(fx:any,width:number,height:number,fillOpacity:number,options?:{tolerant?:boolean}):Gradient|undefined {
  const enabled=activeLayerEffects(fx).filter(([key])=>key==='gradientFill'||key==='gradientFillMulti');
  if(!enabled.length)return;
  if(enabled.length!==1)throw new Error('暂不转换多重渐变叠加。');
  const [,effect]=enabled[0];
  if(enumOf(effect.mode??effect.blendMode,'normal')!=='normal')throw new Error('渐变叠加仅支持正常混合模式。');
  const paint=readGradient(effect,width,height,value(effect.opacity,100)/100,options);
  if(fillOpacity!==0&&(paint.opacity!==1||paint.stops.some(stop=>stop.color.a!==1)))throw new Error('半透明渐变叠加会与底色混合，暂仅支持底层填充不透明度为 0% 的情况。');
  return paint;
}
export function readShadows(fx:any,options?:{globalAngle?:number;tolerant?:boolean}):Shadow[]{
  if(!fx||fx.masterFXSwitch===false)return [];
  if(value(fx.scale,100)!==100)throw new Error('非 100% 的图层效果缩放暂不转换。');
  const allowed=['_obj','scale','masterFXSwitch','numModifyingFX','dropShadow','dropShadowMulti','innerShadow','innerShadowMulti','gradientFill','gradientFillMulti'];
  // PS 2026 adds absent effect presets alongside the applied effects. A disabled
  // but present style still has authored settings and must remain reportable.
  const absentPreset=(effect:any)=>effect?.enabled===false&&effect.present===false;
  const unknown=Object.keys(fx).filter(k=>{
    if(allowed.includes(k)||isColorOverlayEffect(k))return false;
    const entry=fx[k];
    return Array.isArray(entry)?!entry.every(absentPreset):!absentPreset(entry);
  });
  if(unknown.length)throw new Error(`此图层还有未支持的图层样式（${unknown.join('、')}），未丢弃这些效果。`);
  const out:Shadow[]=[];
  for(const [key,type] of [['dropShadow','drop-shadow'],['innerShadow','inner-shadow']] as const){
    const single=fx[key],multi=fx[key+'Multi'];if(single&&multi)throw new Error('阴影同时含单值和多值描述，不能确认次序。');
    for(const s of multi||(single?[single]:[])){
      if(s.enabled===false)continue;
      const usesGlobal=!!(s.useGlobalAngle||s.useGlobalLight);
      if(usesGlobal&&typeof options?.globalAngle!=='number')throw new Error('全局光源阴影暂不转换，请改为独立角度。');
      const rawChoke=value(s.chokeMatte);
      if(value(s.noise)||s.antiAlias||(rawChoke&&!options?.tolerant))throw new Error('带噪点、扩展或抗锯齿轮廓的阴影暂不转换。');
      if(s.transferSpec?.curve){const c=s.transferSpec.curve;if(c.length!==2||value(c[0].horizontal)!==0||value(c[0].vertical)!==0||value(c[1].horizontal)!==255||value(c[1].vertical)!==255)throw new Error('非线性阴影轮廓暂不转换。');}
      const blend=enumOf(s.mode,'multiply'),mapped=blendFromPs(blend);if(blend!=='normal'&&mapped==='NORMAL')throw new Error('阴影混合模式暂不支持。');
      if(type==='drop-shadow'&&s.layerConceals===false)throw new Error('透过图层显示的阴影暂不转换。');
      const rawAngle=usesGlobal?options!.globalAngle!:value(s.localLightingAngle,120);
      const angle=rawAngle*Math.PI/180,distance=value(s.distance);
      const totalBlur=value(s.blur);
      const spread=rawChoke?(s.chokeMatte?._unit==='pixelsUnit'?Math.max(0,rawChoke):Math.round(totalBlur*(Math.min(100,Math.max(0,rawChoke))/100)*100)/100):0;
      const radius=Math.max(0,totalBlur-spread);
      out.push({type,color:{...rgb(s.color),a:value(s.opacity,100)/100},offset:[-Math.cos(angle)*distance,Math.sin(angle)*distance],radius,spread,blendMode:mapped,visible:true});
    }
  }
  if(out.length>16)throw new Error('图层阴影超过 16 项。');return out;
}
export function nativeShadows(effects:Shadow[]):any{
  const result:any={_obj:'layerEffects',scale:unit(100),masterFXSwitch:true};
  for(const [key,type] of [['dropShadow','drop-shadow'],['innerShadow','inner-shadow']] as const){
    const values=effects.filter(s=>s.type===type).map(s=>{
      if(!supportedBlend(s.blendMode))throw new Error('阴影混合模式暂不支持。');
      const hasSpread=s.spread>0;
      const totalBlur=hasSpread?s.radius+s.spread:s.radius;
      const choke=hasSpread?unit(Math.min(100,Math.round((s.spread/Math.max(1,totalBlur))*100))):{_unit:'pixelsUnit',_value:0};
      return {_obj:key,enabled:s.visible,present:true,showInDialog:true,mode:{_enum:'blendMode',_value:blendToPs(s.blendMode)},color:{_obj:'RGBColor',red:s.color.r*255,green:s.color.g*255,blue:s.color.b*255},opacity:unit(s.color.a*100),useGlobalAngle:false,localLightingAngle:{_unit:'angleUnit',_value:Math.atan2(s.offset[1],-s.offset[0])*180/Math.PI},distance:{_unit:'pixelsUnit',_value:Math.hypot(...s.offset)},chokeMatte:choke,blur:{_unit:'pixelsUnit',_value:totalBlur},noise:unit(0),antiAlias:false,transferSpec:{_obj:'shapeCurveType',name:'Linear',curve:[{_obj:'curvePoint',horizontal:0,vertical:0},{_obj:'curvePoint',horizontal:255,vertical:255}]},...(key==='dropShadow'?{layerConceals:true}:{})};
    });if(values.length===1)result[key]=values[0];else if(values.length)result[key+'Multi']=values;
  }return result;
}
