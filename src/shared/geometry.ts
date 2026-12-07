import svgpath from 'svgpath';
import type { Matrix, VectorPath } from './model';

export type Point = [number, number];
export interface PathPoint { anchor: Point; left: Point; right: Point }
export interface Subpath { closed: boolean; operation: 'add' | 'subtract' | 'xor'; points: PathPoint[] }
export function multiply(a: Matrix, b: Matrix): Matrix {
  return [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
}
export function inverse(m: Matrix): Matrix {
  const d = m[0]*m[3]-m[1]*m[2];
  if (Math.abs(d)<1e-10) throw new Error('变换矩阵不可逆。');
  return [m[3]/d,-m[1]/d,-m[2]/d,m[0]/d,(m[2]*m[5]-m[3]*m[4])/d,(m[1]*m[4]-m[0]*m[5])/d];
}
export const apply = (m: Matrix, p: Point): Point => [m[0]*p[0]+m[2]*p[1]+m[4],m[1]*p[0]+m[3]*p[1]+m[5]];
export function normalizePath(d: string, transform: Matrix = [1,0,0,1,0,0]): string {
  const p = svgpath(d).unarc().unshort().abs().matrix(transform);
  const error=(p as unknown as {err?:string}).err;
  if (error) throw new Error(`无效矢量路径：${error}`);
  return p.toString();
}
function area(points: PathPoint[]) {
  // Three-point Gaussian integration is exact for the cubic x*y' - y*x' polynomial.
  // Using anchors alone gives zero area for two-anchor curved contours and loses holes.
  const g=Math.sqrt(3/5),samples:[[number,number],[number,number],[number,number]]=[[(1-g)/2,5/18],[.5,4/9],[(1+g)/2,5/18]];
  let sum=0;
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    for(const [t,w] of samples){const u=1-t;
      const x=u*u*u*a.anchor[0]+3*u*u*t*a.right[0]+3*u*t*t*b.left[0]+t*t*t*b.anchor[0];
      const y=u*u*u*a.anchor[1]+3*u*u*t*a.right[1]+3*u*t*t*b.left[1]+t*t*t*b.anchor[1];
      const dx=3*u*u*(a.right[0]-a.anchor[0])+6*u*t*(b.left[0]-a.right[0])+3*t*t*(b.anchor[0]-b.left[0]);
      const dy=3*u*u*(a.right[1]-a.anchor[1])+6*u*t*(b.left[1]-a.right[1])+3*t*t*(b.anchor[1]-b.left[1]);
      sum+=w*(x*dy-y*dx)/2;
    }
  }
  return sum;
}

// The sampled outline is only used for containment. The emitted path still
// uses the original anchors and Bézier handles.
function outline(points:PathPoint[]):Point[]{
  const result:Point[]=[points[0].anchor];
  const midpoint=(a:Point,b:Point):Point=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
  const distance=(a:Point,b:Point)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
  function flatten(a:Point,b:Point,c:Point,d:Point,depth:number){
    if(depth===0||distance(a,b)+distance(b,c)+distance(c,d)-distance(a,d)<=.001){
      result.push(d);
      return;
    }
    const ab=midpoint(a,b),bc=midpoint(b,c),cd=midpoint(c,d);
    const abc=midpoint(ab,bc),bcd=midpoint(bc,cd),mid=midpoint(abc,bcd);
    flatten(a,ab,abc,mid,depth-1);
    flatten(mid,bcd,cd,d,depth-1);
  }
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    flatten(a.anchor,a.right,b.left,b.anchor,10);
  }
  return result;
}
function containsPoint(polygon:Point[],[x,y]:Point){
  let inside=false;
  for(let i=1;i<polygon.length;i++){
    const [ax,ay]=polygon[i-1],[bx,by]=polygon[i];
    if((ay>y)!==(by>y)&&x<ax+(bx-ax)*(y-ay)/(by-ay))inside=!inside;
  }
  return inside;
}
function nonzeroOperations(contours:Subpath[]):Subpath[]{
  if(contours.length<2)return contours;
  const ordered=contours.map(sub=>({sub,area:sub.closed?area(sub.points):0}))
    .filter(c=>Math.abs(c.area)>1e-8)
    .sort((a,b)=>Math.abs(b.area)-Math.abs(a.area));
  const closed=ordered.map(c=>{
    const polygon=outline(c.sub.points);
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const [x,y] of polygon){
      minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);
    }
    return {...c,polygon,minX,minY,maxX,maxY,winding:0};
  });
  const parents=new Map<Subpath,Subpath>();
  for(let i=0;i<closed.length;i++){
    const child=closed[i];
    let parent;
    // Search from smallest to largest for the immediate enclosing contour.
    for(let j=i-1;j>=0;j--){
      const candidate=closed[j];
      if(Math.abs(candidate.area)>Math.abs(child.area)
        &&candidate.minX<=child.minX&&candidate.minY<=child.minY
        &&candidate.maxX>=child.maxX&&candidate.maxY>=child.maxY
        &&child.polygon.every(p=>containsPoint(candidate.polygon,p))){
        parent=candidate;
        break;
      }
    }
    child.winding=(parent?.winding??0)+Math.sign(child.area);
    child.sub.operation=child.winding===0?'subtract':'add';
    if(parent)parents.set(child.sub,parent.sub);
  }
  const emitted=new Set<Subpath>(),result:Subpath[]=[];
  function emit(sub:Subpath){
    if(emitted.has(sub))return;
    const parent=parents.get(sub);
    if(parent)emit(parent);
    emitted.add(sub);
    result.push(sub);
  }
  for(const sub of contours)emit(sub);
  return result;
}

export function toSubpaths(paths: VectorPath[], transform: Matrix = [1,0,0,1,0,0]): Subpath[] {
  const out: Subpath[]=[];
  for (const path of paths) {
    const current: Subpath[]=[];
    let sub: Subpath | undefined;
    let cursor: Point=[0,0];
    let first: Point=[0,0];
    const point=(anchor: Point,left:Point=anchor): PathPoint=>({anchor,left,right:[...anchor]});
    svgpath(normalizePath(path.d,transform)).iterate((seg) => {
      const c=seg[0];
      if (c==='M') {
        cursor=[Number(seg[1]),Number(seg[2])];first=[...cursor];
        sub={closed:false,operation:path.winding==='evenodd'?'xor':'add',points:[point(cursor)]};current.push(sub);return;
      }
      if(!sub) throw new Error('矢量路径缺少起点。');
      let target: Point;
      if(c==='L') { target=[Number(seg[1]),Number(seg[2])];sub.points.push(point(target));cursor=target; }
      else if(c==='H') { target=[Number(seg[1]),cursor[1]];sub.points.push(point(target));cursor=target; }
      else if(c==='V') { target=[cursor[0],Number(seg[1])];sub.points.push(point(target));cursor=target; }
      else if(c==='C') {
        sub.points[sub.points.length-1].right=[Number(seg[1]),Number(seg[2])];
        target=[Number(seg[5]),Number(seg[6])];sub.points.push(point(target,[Number(seg[3]),Number(seg[4])]));cursor=target;
      } else if(c==='Q') {
        const control:Point=[Number(seg[1]),Number(seg[2])];target=[Number(seg[3]),Number(seg[4])];
        sub.points[sub.points.length-1].right=[cursor[0]+(control[0]-cursor[0])*2/3,cursor[1]+(control[1]-cursor[1])*2/3];
        sub.points.push(point(target,[target[0]+(control[0]-target[0])*2/3,target[1]+(control[1]-target[1])*2/3]));cursor=target;
      } else if(c==='Z') { sub.closed=true;cursor=[...first]; }
      else throw new Error(`无法转换路径命令 ${c}。`);
    });
    for(const s of current) {
      if(s.closed&&s.points.length>1) {
        const last=s.points[s.points.length-1],head=s.points[0];
        if(Math.hypot(last.anchor[0]-head.anchor[0],last.anchor[1]-head.anchor[1])<1e-7) { head.left=last.left;s.points.pop(); }
      }
    }
    for(const s of current)for(const p of s.points)if(![...p.anchor,...p.left,...p.right].every(Number.isFinite))throw new Error('路径包含无效坐标。');
    const drawable=current.filter(s=>s.points.length>1||(s.closed&&s.points.some(p=>[p.left,p.right].some(h=>h[0]!==p.anchor[0]||h[1]!==p.anchor[1]))));
    out.push(...(path.winding==='nonzero'?nonzeroOperations(drawable):drawable));
  }
  return out;
}
export function fromSubpaths(subpaths: Subpath[]): VectorPath[] {
  // All contours travel together so even-odd holes are not separated into independent fills.
  const hasXor=subpaths.some(s=>s.operation==='xor');
  const d=subpaths.map(s=>{
    if(!s.points.length)return '';
    const desired=s.operation==='subtract'?-1:1;
    const points=!hasXor&&Math.sign(area(s.points))!==desired?[...s.points].reverse().map(p=>({anchor:p.anchor,left:p.right,right:p.left})):s.points;
    let d=`M${points[0].anchor.join(' ')}`;
    const edge=(a:PathPoint,b:PathPoint)=>`C${a.right.join(' ')} ${b.left.join(' ')} ${b.anchor.join(' ')}`;
    for(let i=1;i<points.length;i++)d+=edge(points[i-1],points[i]);
    if(s.closed)d+=edge(points[points.length-1],points[0])+'Z';
    return d;
  }).filter(Boolean).join(' ');
  return d?[{winding:hasXor?'evenodd':'nonzero',d}]:[];
}
export function rectanglePath(w:number,h:number,radii:number[]=[0,0,0,0]):VectorPath[] {
  let [a,b,c,d]=radii.map(r=>Math.max(0,Math.min(r,w/2,h/2)));
  return [{winding:'nonzero',d:`M${a} 0H${w-b}A${b} ${b} 0 0 1 ${w} ${b}V${h-c}A${c} ${c} 0 0 1 ${w-c} ${h}H${d}A${d} ${d} 0 0 1 0 ${h-d}V${a}A${a} ${a} 0 0 1 ${a} 0Z`}];
}
export function ellipsePath(w:number,h:number):VectorPath[] { return [{winding:'nonzero',d:`M0 ${h/2}A${w/2} ${h/2} 0 1 0 ${w} ${h/2}A${w/2} ${h/2} 0 1 0 0 ${h/2}Z`}]; }
export function bounds(nodes:{width:number;height:number;transform:Matrix}[]) {
  const points:Point[]=[];
  for(const n of nodes)for(const p of [[0,0],[n.width,0],[n.width,n.height],[0,n.height]])points.push(apply(n.transform,p as Point));
  return {left:Math.min(...points.map(p=>p[0])),top:Math.min(...points.map(p=>p[1])),right:Math.max(...points.map(p=>p[0])),bottom:Math.max(...points.map(p=>p[1]))};
}

/** Visible bounds of filled paths, including extrema between Bézier anchors. */
export function pathBounds(paths:VectorPath[],transform:Matrix){
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const contour of toSubpaths(paths,transform)){
    for(const [axis,index] of [[0,'x'],[1,'y']] as const){
      let min=Infinity,max=-Infinity;
      for(let i=0;i<contour.points.length;i++){
        const start=contour.points[i],end=contour.points[(i+1)%contour.points.length];
        const p0=start.anchor[axis],p1=start.right[axis],p2=end.left[axis],p3=end.anchor[axis];
        min=Math.min(min,p0);max=Math.max(max,p0);
        const a=-p0+3*p1-3*p2+p3,b=2*(p0-2*p1+p2),c=p1-p0;
        const discriminant=b*b-4*a*c;
        const extrema=Math.abs(a)<1e-10
          ?(Math.abs(b)<1e-10?[]:[-c/b])
          :discriminant<0?[]:[(-b-Math.sqrt(discriminant))/(2*a),(-b+Math.sqrt(discriminant))/(2*a)];
        for(const t of extrema){
          if(t<=0||t>=1)continue;
          const u=1-t,value=u*u*u*p0+3*u*u*t*p1+3*u*t*t*p2+t*t*t*p3;
          min=Math.min(min,value);max=Math.max(max,value);
        }
      }
      if(index==='x'){left=Math.min(left,min);right=Math.max(right,max);}
      else {top=Math.min(top,min);bottom=Math.max(bottom,max);}
    }
  }
  if(right>left&&bottom>top)return {x:left,y:top,width:right-left,height:bottom-top};
}
