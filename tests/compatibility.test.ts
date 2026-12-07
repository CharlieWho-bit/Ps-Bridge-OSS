import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';
import { stackingOrder } from '../src/shared/stacking';
test('bundled conversion runs without Node, TextEncoder, TextDecoder or dynamic code generation',async()=>{
  const source=`import {pixelAsset,readAsset} from './src/shared/pixels';
    import {encodePackage,decodePackage} from './src/shared/protocol';
    import {pkg,node,text,noiseAsset} from './tests/fixtures';
    const pixels=new Uint8Array([10,20,30,0]);const asset=pixelAsset(pixels,1,1,4);
    const p=pkg([node({type:'text',text:text(),paths:undefined})]);p.assets.a=noiseAsset();
    const encoded=encodePackage(p),decoded=decodePackage(encoded);
    globalThis.result=JSON.stringify({text:decoded.nodes[0].text.characters,pixels:Array.from(readAsset(asset)),v2:encoded.startsWith('RELAY/2:'),png:decoded.assets.a.data===p.assets.a.data});`;
  const built=await build({stdin:{contents:source,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',target:'es2017',logLevel:'silent'});
  const sandbox:any={btoa,atob};vm.runInNewContext(built.outputFiles[0].text,sandbox,{timeout:5000,contextCodeGeneration:{strings:false,wasm:false}});
  assert.deepEqual(JSON.parse(sandbox.result),{text:'中文🙂Mix',pixels:[10,20,30,0],v2:true,png:true});
});
test('selection click order does not change stacking across nested parents',()=>{
  const page:any={children:[]};const a:any={id:'a',parent:page,children:[]},b:any={id:'b',parent:page};
  const child:any={id:'c',parent:a};a.children=[child];page.children=[a,b];
  assert.deepEqual(stackingOrder([b,child],page,p=>p.children).map(n=>n.id),['c','b']);
  assert.deepEqual(stackingOrder([child,b],page,p=>p.children,true).map(n=>n.id),['b','c']);
});
