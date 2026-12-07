import './encoding';
import { decode, encode, convertIndexedToRgb } from 'fast-png';
import { LIMITS, toBase64, fromBase64 } from './protocol';
import type { Asset } from './model';
export { assetKey, addAsset } from './assets';

export function rgba(data:Uint8Array,width:number,height:number,components:number):Uint8Array {
  if(width*height>LIMITS.pixels||![1,2,3,4].includes(components)||data.length!==width*height*components)throw new Error('图像尺寸或通道数据无效。');
  if(components===4)return data;
  const out=new Uint8Array(width*height*4);
  for(let i=0,j=0;i<data.length;i+=components,j+=4) {
    out[j]=data[i];out[j+1]=components<3?data[i]:data[i+1];out[j+2]=components<3?data[i]:data[i+2];
    out[j+3]=components===2?data[i+1]:components===4?data[i+3]:255;
  }
  return out;
}
export function isOpaque(data:Uint8Array,components:number):boolean {
  if(components===1||components===3)return true;
  if(components!==2&&components!==4)return false;
  for(let i=components-1;i<data.length;i+=components)if(data[i]!==255)return false;
  return true;
}
export function pixelAsset(data:Uint8Array,width:number,height:number,components:number):Asset {
  return {mime:'image/png',data:toBase64(encode({width,height,data:rgba(data,width,height,components),channels:4,depth:8},{zlib:{level:1}})),width,height};
}
export function readAsset(asset:Asset):Uint8Array {
  if(asset.width*asset.height>LIMITS.pixels)throw new Error('图片尺寸超过上限。');
  const decoded=decode(fromBase64(asset.data),{checkCrc:true});
  if(decoded.width!==asset.width||decoded.height!==asset.height||(decoded.depth!==8&&!decoded.palette))throw new Error('仅支持有效的 8 位或索引色 PNG 图片。');
  if(decoded.palette){const data=convertIndexedToRgb(decoded);return rgba(data,decoded.width,decoded.height,data.length/(decoded.width*decoded.height));}
  const out=rgba(new Uint8Array(decoded.data.buffer,decoded.data.byteOffset,decoded.data.byteLength),decoded.width,decoded.height,decoded.channels);
  if(decoded.transparency){for(let i=0;i<out.length;i+=4){const t=decoded.transparency;if(decoded.channels===1?out[i]===t[0]:out[i]===t[0]&&out[i+1]===t[1]&&out[i+2]===t[2])out[i+3]=0;}}
  return out;
}
