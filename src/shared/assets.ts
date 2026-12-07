import type { Asset } from './model';

// PNGs from the design host need fingerprinting, not a pixel codec in its sandbox.
export function assetKey(data:string):string {
  let h=2166136261;for(let i=0;i<data.length;i++)h=Math.imul(h^data.charCodeAt(i),16777619);
  return `png-${(h>>>0).toString(16)}-${data.length}`;
}
export function addAsset(assets:Record<string,Asset>,asset:Asset):string {
  let key=assetKey(asset.data);let suffix=0;
  while(assets[key]&&assets[key].data!==asset.data)key=`${assetKey(asset.data)}-${++suffix}`;
  assets[key]=asset;return key;
}
