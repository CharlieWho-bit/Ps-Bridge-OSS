import { IDENTITY, issue, walk, type BridgeNode, type Issue, type Matrix } from '../shared/model';
import { bounds, multiply } from '../shared/geometry';
import { styleIssues } from '../shared/styles';
import { supportedBlend, textMetrics } from './descriptors';
import { gradientGeometry, nativeShadows, planGradientStops } from './styles';

// This planner is shared by jsDesign copy and Photoshop paste. It takes only
// bridge nodes and needs neither native host nor encoded image assets.
export function* contentBoxes(children:BridgeNode[],parentTransform:Matrix):Generator<{width:number;height:number;transform:Matrix}> {
  for(const child of children){
    if(!child.visible||child.opacity===0)continue;
    const transform=multiply(parentTransform,child.transform);
    let margin=child.stroke&&child.stroke.align!=='inside'?child.stroke.width:0;
    for(const effect of child.effects??[]){
      if(effect.visible&&effect.type==='drop-shadow')margin=Math.max(margin,Math.max(...effect.offset.map(Math.abs))+effect.radius*2+effect.spread);
    }
    yield {width:child.width+2*margin,height:child.height+2*margin,transform:multiply(transform,[1,0,0,1,-margin,-margin])};
    if(child.type!=='frame'||child.clipsContent===false)yield* contentBoxes(child.children,transform);
  }
}
function frameOverflows(frame:BridgeNode):boolean {
  for(const child of contentBoxes(frame.children,IDENTITY)){
    const box=bounds([child]);
    if(box.left<-.01||box.top<-.01||box.right>frame.width+.01||box.bottom>frame.height+.01)return true;
  }
  return false;
}

export function planPhotoshopImport(nodes:BridgeNode[],experimentalStyles:boolean,autoFallback=false) {
  const issues=styleIssues(nodes,experimentalStyles),worlds=new Map<string,Matrix>();
  const groupFrames=new Set<string>();
  walk(nodes,(n,parent)=>{
    const world=multiply(parent?worlds.get(parent.id)!:IDENTITY,n.transform);worlds.set(n.id,world);
    if(!supportedBlend(n.blendMode))issues.push(issue(n,autoFallback?'BLEND_APPROXIMATED':'BLEND_UNSUPPORTED',autoFallback?`PS 尚未映射混合模式 ${n.blendMode}，已改用正常混合。`:`PS 尚未映射混合模式 ${n.blendMode}。`,autoFallback?'warning':'error'));
    if(n.fills.length>1)issues.push(issue(n,'MULTIPLE_FILLS','多个填充尚不能保持等价编辑。'));
    let adjustedStops=false;
    for(const paint of [...n.fills,...(n.stroke?[n.stroke.paint]:[]),...(n.text?.gradient?[n.text.gradient]:[])]){
      if(paint.type!=='gradient')continue;
      try{
        gradientGeometry(paint,n.width,n.height);
        if(planGradientStops(paint.stops).adjusted)adjustedStops=true;
      }catch(e){
        issues.push(issue(n,'GRADIENT_GEOMETRY',(e as Error).message));
      }
    }
    if(adjustedStops)issues.push(issue(n,'GRADIENT_STOPS_ADJUSTED','渐变色标已按位置排列，重合色标放在相邻位置，仍可编辑。请核对颜色交界。','warning'));
    if(n.effects?.length)try{nativeShadows(n.effects);}catch(e){issues.push(issue(n,'SHADOW_PARAMETERS',String((e as Error).message)));}
    if((n.text?.gradient||n.effects?.length||[...n.fills,...(n.stroke?[n.stroke.paint]:[])].some(f=>f.type==='gradient'))&&world.slice(0,4).some((v,i)=>Math.abs(v-IDENTITY[i])>1e-5))issues.push(issue(n,'STYLE_TRANSFORM','带渐变／阴影的旋转、缩放或斜切图层尚未完成原生映射，请先应用变换。'));
    if(n.text?.gradient&&!n.text.characters.trim())issues.push(issue(n,'TEXT_GRADIENT_EMPTY','空白文字没有可定位的渐变边界。'));
    if(n.text?.runs.some(r=>r.style.color.a!==1))issues.push(issue(n,'TEXT_ALPHA','PS 文字的分段填充透明度尚未完成等价映射；请使用整层透明度。'));
    if(n.type==='frame') {
      const overflows=frameOverflows(n);
      if(parent&&n.clipsContent!==false&&overflows){
        issues.push(issue(n,'NESTED_ARTBOARD','内部画板正在裁切超出边界的内容，普通编组无法保留该裁切。'));
      }else if(parent||n.clipsContent===false&&overflows){
        groupFrames.add(n.id);
        issues.push(issue(n,'FRAME_AS_GROUP',parent?'内部画板转为可编辑编组，背景和子层分别保留。':'画板转为可编辑编组，以保留未裁切的外溢内容。','warning'));
      }else if(Math.abs(world[1])>1e-6||Math.abs(world[2])>1e-6||world[0]<0||world[3]<0){
        issues.push(issue(n,'ARTBOARD_TRANSFORM','PS 画板不支持旋转、斜切或镜像，请在源端使用普通编组。'));
      }
    }
    if(n.type==='text'){
      const metrics=textMetrics(world);
      if(!metrics.uniform)issues.push(issue(n,'TEXT_TRANSFORM','文字的非等比缩放、斜切或镜像尚未完成原生映射；请先应用变换或改用外观渲染。'));
    }
    if(n.type==='image') {
      const m=world;if(Math.abs(m[0]*m[2]+m[1]*m[3])>1e-5||m[0]*m[3]-m[1]*m[2]<0)issues.push(issue(n,'IMAGE_SKEW','图片的斜切或镜像暂未完成双向映射。'));
    }
    if(n.stroke&&(Math.abs(Math.hypot(world[0],world[1])-1)>1e-5||Math.abs(Math.hypot(world[2],world[3])-1)>1e-5||Math.abs(world[0]*world[2]+world[1]*world[3])>1e-5))issues.push(issue(n,'STROKE_TRANSFORM','含描边的缩放或斜切变换尚未完成等价映射；请先在源端应用缩放。'));
  });
  return {issues,groupFrames};
}

export function appendPhotoshopImportIssues(source:Issue[],target:Issue[]):Issue[]{
  const key=(i:Issue)=>`${i.nodeId}:${i.code}:${i.severity}`;
  const existing=new Set(source.map(key));
  return [...source,...target.filter(i=>!existing.has(key(i)))];
}
