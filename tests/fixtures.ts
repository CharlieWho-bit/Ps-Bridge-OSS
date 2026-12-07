import type { BridgeNode, BridgePackage, TextData, TextStyle } from '../src/shared/model';
import { pixelAsset } from '../src/shared/pixels';
export function noiseAsset(width=128,height=128,seed=41){
  const bytes=new Uint8Array(width*height*4);
  for(let i=0;i<bytes.length;i++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;bytes[i]=seed&255;}
  return pixelAsset(bytes,width,height,4);
}
export function node(overrides:Partial<BridgeNode>={}):BridgeNode {
  return {id:'shape-1',name:'矢量',type:'vector',width:100,height:80,transform:[1,0,0,1,10,20],opacity:1,visible:true,blendMode:'NORMAL',children:[],fills:[{type:'solid',color:{r:.2,g:.4,b:.8,a:1}}],paths:[{d:'M0 0L100 20L80 80L20 60Z',winding:'nonzero'}],...overrides};
}
export const style=(overrides:Partial<TextStyle>={}):TextStyle=>({family:'Example Sans',style:'Regular',size:24,color:{r:.1,g:.2,b:.3,a:1},tracking:50,leading:30,underline:false,strike:false,...overrides});
export const text=():TextData=>({characters:'中文🙂Mix',mode:'box',align:'center',runs:[{from:0,to:4,style:style()},{from:4,to:7,style:style({style:'Bold',color:{r:.8,g:0,b:.2,a:1}})}]});
export const pkg=(nodes:BridgeNode[]=[node()]):BridgePackage=>({format:'relay-design-bridge',version:1,source:'jsdesign',createdAt:'2026-10-19T00:00:00Z',nodes,assets:{},issues:[]});
