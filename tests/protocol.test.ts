import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, strToU8, zipSync, unzipSync } from 'fflate';
import { encodePackage, decodePackage, validatePackage, LIMITS, toBase64, fromBase64 } from '../src/shared/protocol';
import { pixelAsset, readAsset, rgba, addAsset } from '../src/shared/pixels';
import { node, pkg, text, noiseAsset } from './fixtures';
import { encode as encodePng } from 'fast-png';
test('compressed clipboard roundtrip preserves Chinese, emoji, text runs and zero opacity',()=>{
  const p=pkg([node({type:'text',name:'中文标题🙂',opacity:0,visible:false,text:text(),paths:undefined})]);
  assert.deepEqual(decodePackage(encodePackage(p)),JSON.parse(JSON.stringify(p)));
});
test('transparent PNG roundtrip is byte exact, including RGB beneath alpha',()=>{
  const pixels=new Uint8Array([120,80,240,0,10,20,30,127,255,255,255,255]);
  const a=pixelAsset(pixels,3,1,4);assert.deepEqual(readAsset(a),pixels);
});
test('grayscale and gray-alpha expand without whitening transparent pixels',()=>{
  assert.deepEqual(rgba(new Uint8Array([12,20]),2,1,1),new Uint8Array([12,12,12,255,20,20,20,255]));
  assert.deepEqual(rgba(new Uint8Array([12,0]),1,1,2),new Uint8Array([12,12,12,0]));
});
test('identical image assets are deduplicated',()=>{
  const assets={};const a=pixelAsset(new Uint8Array([1,2,3,4]),1,1,4);
  assert.equal(addAsset(assets,a),addAsset(assets,{...a}));assert.equal(Object.keys(assets).length,1);
});
test('asset references and PNG header dimensions are validated',()=>{
  assert.throws(()=>validatePackage(pkg([node({type:'image',asset:'missing',paths:undefined})])),/缺少素材/);
  const p=pkg();p.assets.a={...pixelAsset(new Uint8Array([1,2,3,4]),1,1,4),width:2};assert.throws(()=>validatePackage(p),/尺寸/);
});
test('header-only asset validation still rejects malformed encoding beyond the header',()=>{
  const p=pkg();p.assets.a=pixelAsset(new Uint8Array([1,2,3,4]),1,1,4);
  p.assets.a.data=p.assets.a.data.slice(0,-4)+'!AAA';
  assert.throws(()=>validatePackage(p),/编码/);
  p.assets.a.data=toBase64(new Uint8Array(24));assert.throws(()=>validatePackage(p),/PNG/);
});
test('foreign clipboard and malformed base64 are rejected',()=>{
  assert.throws(()=>decodePackage('普通文字'),/不是 Ps Bridge/);assert.throws(()=>decodePackage('RELAY/1:!@@!'),/编码/);
});
test('duplicate nodes and incomplete rich-text ranges are rejected',()=>{
  assert.throws(()=>validatePackage(pkg([node(),node()])),/重复/);
  const t=text();t.runs[0].to=3;assert.throws(()=>validatePackage(pkg([node({type:'text',text:t})])),/Unicode|样式/);
});
test('deep clipboard payload is bounded before recursive schema traversal',()=>{
  const p=pkg();let n=p.nodes[0];for(let i=0;i<50;i++){n.type='group';n.children=[node({id:`n-${i}`})];n=n.children[0];}
  assert.throws(()=>validatePackage(p),/嵌套深度/);
});
test('decompression limit is enforced incrementally',()=>{
  const old=LIMITS.jsonBytes;LIMITS.jsonBytes=1024;
  try{assert.throws(()=>decodePackage('RELAY/1:'+toBase64(gzipSync(strToU8('x'.repeat(8192))))),/安全上限/);}finally{LIMITS.jsonBytes=old;}
});
test('missing alpha channel data is rejected instead of inventing pixels',()=>{assert.throws(()=>rgba(new Uint8Array([1,2]),1,1,4));});

test('empty paths are cleaned before geometry checks with named reporting and no empty-vector success',()=>{
  const p=pkg(),original=p.nodes[0].paths![0];p.nodes[0].paths!.unshift({d:' ',winding:'nonzero'});
  const clean=validatePackage(p);assert.deepEqual(clean.nodes[0].paths,[original]);assert.equal(p.nodes[0].paths!.length,2);
  assert.equal(clean.issues[0].code,'EMPTY_PATH_IGNORED');assert.equal(clean.issues[0].nodeName,'矢量');
  assert.equal(validatePackage(clean).issues.length,1);
  p.nodes[0].paths=[{d:'',winding:'nonzero'}];assert.throws(()=>validatePackage(p),/矢量“矢量”缺少路径/);
  p.nodes[0].paths=[{d:'M0 0',winding:'nonzero'}];assert.throws(()=>validatePackage(p),/没有可绘制/);
  p.nodes[0].paths=[{d:null as any,winding:'nonzero'}];assert.throws(()=>validatePackage(p),/格式不完整/);
});

test('RGBA encoding reuses the source without modifying pixels',()=>{
  const pixels=new Uint8Array([11,22,33,0,44,55,66,127]),before=pixels.slice();
  assert.equal(rgba(pixels,2,1,4),pixels);assert.deepEqual(readAsset(pixelAsset(pixels,2,1,4)),before);assert.deepEqual(pixels,before);
});

test('image transport stores original PNG bytes, preserves editable children and still reads legacy data',()=>{
  const p=pkg([node({type:'frame',paths:undefined,children:[node({id:'image',type:'image',asset:'a',paths:undefined}),node({id:'text',type:'text',text:text(),paths:undefined}),node({id:'vector'})]})]);
  p.assets.a=noiseAsset();const original=JSON.stringify(p),encoded=encodePackage(p);
  assert.ok(encoded.startsWith('RELAY/2:'));
  let entries=0;const files=unzipSync(fromBase64(encoded.slice(8)),{filter:f=>{assert.equal(f.compression,0);entries++;return true;}});
  assert.equal(entries,2);assert.deepEqual(files['images/0.png'],fromBase64(p.assets.a.data));
  assert.deepEqual(decodePackage(encoded),JSON.parse(original));assert.equal(JSON.stringify(p),original);
  const legacy=encodePackage(p,'legacy');assert.ok(legacy.startsWith('RELAY/1:'));assert.deepEqual(decodePackage(legacy),JSON.parse(original));
});

test('image transport rejects compressed ZIP entries, extra entries, missing images and truncated data',()=>{
  const p=pkg([node({type:'image',asset:'a',paths:undefined})]);p.assets.a=noiseAsset();
  const good=fromBase64(encodePackage(p).slice(8)),files=unzipSync(good);
  const wrap=(data:Uint8Array)=>'RELAY/2:'+toBase64(data);
  assert.throws(()=>decodePackage(wrap(zipSync(files,{level:6}))),/编码方式/);
  assert.throws(()=>decodePackage(wrap(zipSync({...files,'unknown.txt':strToU8('extra')},{level:0}))),/未知条目/);
  const extra={...files,'images/1.png':files['images/0.png']};
  assert.throws(()=>decodePackage(wrap(zipSync(extra,{level:0}))),/未引用/);
  delete files['images/0.png'];assert.throws(()=>decodePackage(wrap(zipSync(files,{level:0}))),/缺少图片/);
  assert.throws(()=>decodePackage(wrap(good.subarray(0,20))),/不完整/);
  assert.throws(()=>decodePackage(wrap(good.subarray(0,good.length-10))));
  const oversized=good.slice(),central=Buffer.from(oversized).indexOf(Buffer.from([80,75,1,2]));assert.ok(central>=0);
  const view=new DataView(oversized.buffer);view.setUint32(central+20,0x7fffffff,true);view.setUint32(central+24,0x7fffffff,true);
  assert.throws(()=>decodePackage(wrap(oversized)),/尺寸无效/);
  assert.throws(()=>decodePackage('RELAY/3:AAAA'),/更新两端/);
  const future=gzipSync(strToU8(JSON.stringify({...pkg([node()]),version:4})));
  for(const encoded of ['RELAY/1:'+toBase64(future),'RELAY/2:'+toBase64(zipSync({'relay.json.gz':future},{level:0}))]){
    assert.throws(()=>decodePackage(encoded),/更新两端插件后重新复制/);
  }
});

test('image transport bounds metadata expansion and rejects duplicate filenames',()=>{
  const p=pkg([node({type:'image',asset:'a',paths:undefined})]);p.assets.a=noiseAsset();
  const files=unzipSync(fromBase64(encodePackage(p).slice(8)));
  const old=LIMITS.jsonBytes;
  try{
    LIMITS.jsonBytes=1024;
    const bomb=zipSync({'relay.json.gz':gzipSync(strToU8('x'.repeat(8192)))},{level:0});
    assert.throws(()=>decodePackage('RELAY/2:'+toBase64(bomb)),/安全上限/);
    LIMITS.jsonBytes=2000;
    assert.throws(()=>decodePackage('RELAY/2:'+toBase64(zipSync(files,{level:0}))),/安全上限/);
  }finally{LIMITS.jsonBytes=old;}
  const duplicate=zipSync({...files,'images/1.png':files['images/0.png']},{level:0});
  const from=strToU8('images/1.png'),to=strToU8('images/0.png');
  for(let i=0;i<=duplicate.length-from.length;i++)if(from.every((b,j)=>duplicate[i+j]===b))duplicate.set(to,i);
  assert.throws(()=>decodePackage('RELAY/2:'+toBase64(duplicate)),/重复/);
});

test('auto transport falls back to legacy when a valid metadata-rich PNG only fits after compression',()=>{
  const pixels=new Uint8Array([11,22,33,127]),png=encodePng({width:1,height:1,data:pixels,channels:4,text:{Comment:'A'.repeat(100000)}});
  const p=pkg([node({type:'image',asset:'a',paths:undefined})]);p.assets.a={mime:'image/png',width:1,height:1,data:toBase64(png)};
  assert.deepEqual(readAsset(p.assets.a),pixels);
  const old=LIMITS.clipboardBytes;
  try{
    for(const limit of [32*1024,p.assets.a.data.length+10]){
      LIMITS.clipboardBytes=limit;const encoded=encodePackage(p);
      assert.ok(encoded.startsWith('RELAY/1:'));assert.ok(encoded.length<=limit);
      assert.equal(decodePackage(encoded).assets.a.data,p.assets.a.data);
    }
  }finally{LIMITS.clipboardBytes=old;}
  const noise=pkg([node({type:'image',asset:'a',paths:undefined})]);noise.assets.a=noiseAsset();
  const oldJson=LIMITS.jsonBytes;
  try{
    LIMITS.jsonBytes=strToU8(JSON.stringify(noise)).length;
    assert.equal(decodePackage(encodePackage(noise)).assets.a.data,noise.assets.a.data);
  }finally{LIMITS.jsonBytes=oldJson;}
});
