import { issue,walk,type BridgeNode,type Gradient,type Issue } from './model';
import { multiply } from './geometry';

type PaintBox={x:number;y:number;width:number;height:number};
// Preserve the gradient in document coordinates when hosts normalize it
// against different rectangles (text layout box versus rendered glyphs).
export function rebaseGradient(paint:Gradient,source:PaintBox,target:PaintBox):Gradient {
  if(![source.width,source.height,target.width,target.height].every(v=>Number.isFinite(v)&&v>0))throw new Error('无法读取文字渐变的有效定位边界。');
  return {...paint,transform:multiply(paint.transform,[
    target.width/source.width,0,0,target.height/source.height,
    (target.x-source.x)/source.width,(target.y-source.y)/source.height,
  ])};
}
// One global policy for the whole plugin: the panel no longer exposes a
// per-operation experimental checkbox. Limited gradient/shadow mappings are
// always represented and reported as warnings; unsupported parameters still
// raise errors. A real two-host visual comparison is still required.
export const EXPERIMENTAL_STYLES=true;
export function styleIssues(nodes:BridgeNode[],experimental=EXPERIMENTAL_STYLES):Issue[]{
  const issues:Issue[]=[];walk(nodes,n=>{
    if(n.text?.gradient||n.effects?.length||[...n.fills,...(n.stroke?[n.stroke.paint]:[])].some(p=>p.type==='gradient'))issues.push(issue(n,'STYLE_EXPERIMENTAL',experimental?'渐变／阴影使用受限映射：参数保持可编辑，需核对两端外观。':'渐变／阴影映射尚未启用。',experimental?'warning':'error'));
  });return issues;
}
export function styleVersion(nodes:BridgeNode[]):1|2|3 {
  let version:1|2|3=1;
  walk(nodes,n=>{
    if(n.text?.gradient)version=3;
    else if(version===1&&(n.effects?.length||[...n.fills,...(n.stroke?[n.stroke.paint]:[])].some(p=>p.type==='gradient'&&p.kind==='angular')))version=2;
  });
  return version;
}
