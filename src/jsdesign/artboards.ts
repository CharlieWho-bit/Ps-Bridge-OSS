import { walk, type BridgeNode, type BridgePackage } from '../shared/model';
import { validatePackage } from '../shared/protocol';

// Use source canvas geometry, never selected pixel bounds. Rebase only root
// translations; native text/vector matrices and all descendant positions survive.
export function prepareArtboards(pkg:BridgePackage,enabled=true):BridgePackage {
  const p=validatePackage(pkg);
  if(!enabled||p.source!=='photoshop'||p.nodes.every(n=>n.type==='frame'))return p;
  const ids=new Set<string>();walk(p.nodes,n=>ids.add(n.id));
  const byRoot=new Map<string,NonNullable<BridgePackage['sourceCanvases']>[number]>();
  for(const canvas of p.sourceCanvases||[])for(const id of canvas.nodeIds)byRoot.set(id,canvas);
  const missing=p.nodes.find(n=>n.type!=='frame'&&!byRoot.has(n.id));
  if(missing)throw new Error('复制数据缺少 PS 原画板／画布尺寸，请更新 PS 端并重新复制，或取消勾选「按 PS 原尺寸新建画板」。');
  const frames=new Map<string,BridgeNode>(),nodes:BridgeNode[]=[];let serial=0;
  for(const n of p.nodes){
    if(n.type==='frame'){nodes.push(n);continue;}
    const canvas=byRoot.get(n.id)!;let frame=frames.get(canvas.id);
    if(!frame){
      let id:string;do{id=`ps-bridge-canvas-${++serial}`;}while(ids.has(id));ids.add(id);
      frame={id,name:canvas.name||'Photoshop 画板',type:'frame',width:canvas.width,height:canvas.height,transform:[1,0,0,1,canvas.left,canvas.top],visible:true,opacity:1,blendMode:'NORMAL',children:[],fills:[],clipsContent:true,...(canvas.bridgeId?{bridgeId:canvas.bridgeId}:{}),
        sourceProvenance:{scope:'selection',completeness:canvas.completeness??'complete'}};
      frames.set(canvas.id,frame);nodes.push(frame);
    }
    const completeness=n.sourceProvenance?.completeness??'unknown';
    if(completeness==='partial'||(completeness==='unknown'&&frame.sourceProvenance!.completeness==='complete'))
      frame.sourceProvenance!.completeness=completeness;
    const transform:[number,number,number,number,number,number]=[...n.transform];transform[4]-=canvas.left;transform[5]-=canvas.top;
    frame.children.push({...n,transform});
  }
  return validatePackage({...p,nodes,sourceCanvases:undefined});
}
