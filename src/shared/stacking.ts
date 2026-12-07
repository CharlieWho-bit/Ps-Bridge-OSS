// Selection arrays describe click order in some hosts. Derive visual order from the tree.
export function stackingOrder<T extends {id:string|number;parent?:any}>(nodes:T[],root:any,children:(parent:any)=>ArrayLike<T>,topFirst=false):T[] {
  const key=(node:T):number[]=>{
    const result:number[]=[];let current:any=node;
    for(let depth=0;current&&current!==root&&depth<128;depth++){
      const parent=current.parent??root;const list=Array.from(children(parent)??[]);
      const index=list.findIndex(n=>n.id===current.id);result.unshift(topFirst?list.length-1-index:index);
      current=parent;
    }
    return result;
  };
  return nodes.map(node=>({node,key:key(node)})).sort((a,b)=>{
    for(let i=0;i<Math.min(a.key.length,b.key.length);i++)if(a.key[i]!==b.key[i])return a.key[i]-b.key[i];
    return a.key.length-b.key.length;
  }).map(v=>v.node);
}
