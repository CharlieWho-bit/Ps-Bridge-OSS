import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { encodePackage, decodePackage } from '../src/shared/protocol.ts';
import { pixelAsset } from '../src/shared/pixels.ts';
import { node, pkg, text, noiseAsset } from '../tests/fixtures.ts';
import type { BridgePackage } from '../src/shared/model.ts';

const median=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
function measure<T>(fn:()=>T){
  fn();fn();const ms:number[]=[];let value:T;
  for(let i=0;i<5;i++){const started=performance.now();value=fn();ms.push(performance.now()-started);}
  return {value:value!,ms:ms.map(n=>Number(n.toFixed(2))),medianMs:Number(median(ms).toFixed(2))};
}
function images(size:number,smooth=false):BridgePackage {
  const p=pkg([]);
  for(let i=0;i<3;i++){
    const id='image-'+i;p.nodes.push(node({id,type:'image',asset:id,paths:undefined,width:size,height:size}));
    if(!smooth)p.assets[id]=noiseAsset(size,size,41+i);
    else {
      const pixels=new Uint8Array(size*size*4);
      for(let y=0;y<size;y++)for(let x=0;x<size;x++){
        const offset=(y*size+x)*4;pixels.set([x%256,y%256,(x+y+i)%256,(x+y)%256],offset);
      }
      p.assets[id]=pixelAsset(pixels,size,size,4);
    }
  }
  return p;
}
const samples:[string,BridgePackage][]=[['text-vector',pkg([node(),node({id:'text',type:'text',text:text(),paths:undefined})])],
  ['3x128-noise',images(128)],['3x512-noise',images(512)],['3x512-gradient',images(512,true)]];
const rows=[];
for(const [sample,p] of samples)for(const transport of ['legacy','auto'] as const){
  const encode=measure(()=>encodePackage(p,transport)),decode=measure(()=>decodePackage(encode.value));
  assert.deepEqual(decode.value,JSON.parse(JSON.stringify(p)));
  rows.push({sample,transport,prefix:encode.value.slice(0,8),characters:encode.value.length,
    encodeMs:encode.ms,encodeMedianMs:encode.medianMs,decodeMs:decode.ms,decodeMedianMs:decode.medianMs});
}
const report={date:new Date().toISOString(),node:process.version,cpu:cpus()[0]?.model,
  scope:'Local Node codec only. Pre-generated PNG assets; excludes native PS capture, PNG encoding, clipboard permissions, host node creation and canvas rendering.',
  warmups:2,runs:5,rows};
if(process.argv.includes('--save'))await writeFile(new URL('../docs/PERFORMANCE.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
