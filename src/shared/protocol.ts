import { gzipSync, Gunzip, strToU8, strFromU8, zipSync, unzipSync } from 'fflate';
import { fromByteArray, toByteArray } from 'base64-js';
import { packageSchema, type BridgePackage, type BridgeNode, type Issue, walk, issue } from './model';
import { toSubpaths } from './geometry';

export const LIMITS={clipboardBytes:32*1024*1024,jsonBytes:64*1024*1024,pixels:24_000_000,totalPixels:48_000_000,nodes:10000,depth:48};
const PREFIX='RELAY/1:';
const IMAGE_PREFIX='RELAY/2:';
const MANIFEST='relay.json.gz';
const imageFilename=(name:string)=>/^images\/(0|[1-9][0-9]{0,4})\.(png|jpg)$/.test(name);
export function toBase64(bytes:Uint8Array):string {
  return fromByteArray(bytes);
}
export function fromBase64(text:string):Uint8Array {
  checkBase64(text);
  return toByteArray(text);
}
function checkBase64(text:string) {
  if(!/^[A-Za-z0-9+/]*={0,2}$/.test(text)||text.length%4)throw new Error('剪贴板中的编码数据无效。');
}
function checkTree(raw:unknown) {
  if(!raw||typeof raw!=='object')throw new Error('剪贴板中没有 Ps Bridge 图层数据。');
  const {format,version,nodes}=raw as Partial<BridgePackage>;
  if(format==='relay-design-bridge' && typeof version==='number' && version>3){
    throw new Error('图层数据使用了更高版本的协议。请更新两端插件后重新复制。PS 安装包可在即时设计面板底部下载。');
  }
  if(!Array.isArray(nodes))throw new Error('图层数据缺少节点列表。');
  const stack=nodes.map(n=>({n,depth:1}));let count=0;
  while(stack.length) {
    const {n,depth}=stack.pop()!;
    if(++count>LIMITS.nodes||depth>LIMITS.depth)throw new Error('图层数量或嵌套深度超出安全上限，请缩小选择。');
    if(n&&typeof n==='object'&&Array.isArray(n.children))for(const child of n.children)stack.push({n:child,depth:depth+1});
  }
}
export function validatePackage(raw:unknown):BridgePackage {
  checkTree(raw);
  const parsed=packageSchema.safeParse(raw);
  if(!parsed.success)throw new Error(`图层数据格式不完整：${parsed.error.issues[0]?.path.join('.')||'根节点'}。`);
  const p=parsed.data,ids=new Set<string>();
  let totalPixels=0;
  for(const asset of Object.values(p.assets)) {
    const px=asset.width*asset.height;totalPixels+=px;
    if(px>LIMITS.pixels||totalPixels>LIMITS.totalPixels)throw new Error('图片像素总量过大，请分批复制。');
    // Validate the whole encoding, but only allocate the header here.
    // The host/image decoder consumes the full image when creating the image layer.
    checkBase64(asset.data);
    const bytes=toByteArray(asset.data.slice(0,32));
    if(asset.mime==='image/jpeg'){
      if(bytes.length<3||bytes[0]!==0xff||bytes[1]!==0xd8||bytes[2]!==0xff)throw new Error('图片不是有效 JPEG。');
    }else{
      if(bytes.length<24||[137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82].some((b,i)=>bytes[i]!==b))throw new Error('图片不是有效 PNG。');
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      if(view.getUint32(16)!==asset.width||view.getUint32(20)!==asset.height)throw new Error('PNG 尺寸与数据声明不一致。');
    }
  }
  walk(p.nodes,n=>{
    if(n.text?.gradient&&p.version<3)throw new Error('文字渐变需要图层协议 v3，请更新两端插件后重新复制。');
    if(p.version===1&&(n.effects!==undefined||[...n.fills,...(n.stroke?[n.stroke.paint]:[])].some(f=>f.type==='gradient'&&f.kind==='angular')))throw new Error('新版渐变／效果需要图层协议 v2，请更新两端插件后重新复制。');
    if(ids.has(n.id))throw new Error('图层标识重复，无法安全粘贴。');ids.add(n.id);
    if(n.type==='text') {
      if(!n.text)throw new Error(`文字“${n.name}”缺少内容。`);
      let cursor=0;
      for(const r of n.text.runs) {
        if(r.from!==cursor||r.to<=r.from||r.to>n.text.characters.length)throw new Error(`文字“${n.name}”的样式范围无效。`);
        for(const pos of [r.from,r.to]) if(pos>0&&pos<n.text.characters.length&&/[\uD800-\uDBFF]/.test(n.text.characters[pos-1])&&/[\uDC00-\uDFFF]/.test(n.text.characters[pos]))throw new Error('文字样式切断了 Unicode 字符。');
        cursor=r.to;
      }
      if(cursor!==n.text.characters.length)throw new Error(`文字“${n.name}”的样式没有覆盖全部内容。`);
    }
    if(n.type==='vector') {
      const paths=n.paths||[];
      n.paths=paths.filter(path=>path.d.trim().length>0);
      if(n.paths.length!==paths.length&&!p.issues.some(i=>i.code==='EMPTY_PATH_IGNORED'&&i.nodeId===n.id))p.issues.push(issue(n,'EMPTY_PATH_IGNORED','忽略了不含几何数据的空路径，其余路径保持可编辑。','warning'));
      if(!n.paths?.length)throw new Error(`矢量“${n.name}”缺少路径。`);
      if(!toSubpaths(n.paths).length)throw new Error(`矢量“${n.name}”没有可绘制的路径。`);
    }
    if(n.type==='image'&&(!n.asset||!p.assets[n.asset]))throw new Error(`图片“${n.name}”缺少素材。`);
    if(!['frame','group'].includes(n.type)&&n.children.length)throw new Error('非容器图层包含子图层。');
    if(Math.abs(n.transform[0]*n.transform[3]-n.transform[1]*n.transform[2])<1e-9)throw new Error(`图层“${n.name}”的缩放为零。`);
  });
  const canvasIds=new Set<string>(),assigned=new Set<string>(),roots=new Set(p.nodes.map(n=>n.id));
  for(const canvas of p.sourceCanvases||[]){
    if(p.source!=='photoshop'||canvasIds.has(canvas.id))throw new Error('源画板信息无效或重复。');canvasIds.add(canvas.id);
    for(const id of canvas.nodeIds){if(!roots.has(id)||assigned.has(id))throw new Error('源画板与选中图层的对应关系无效。');assigned.add(id);}
  }
  return p;
}
function jsonBytes(raw:unknown):Uint8Array {
  const json=strToU8(JSON.stringify(raw));
  if(json.length>LIMITS.jsonBytes)throw new Error('图层数据过大，请分批复制。');
  return json;
}
function clipboard(prefix:string,bytes:Uint8Array):string {
  if(prefix.length+4*Math.ceil(bytes.length/3)>LIMITS.clipboardBytes)throw new Error(`剪贴板数据超过 ${Math.round(LIMITS.clipboardBytes/(1024*1024))} MB，请分批复制。`);
  return prefix+toBase64(bytes);
}
export function encodePackage(raw:BridgePackage,transport:'auto'|'legacy'='auto'):string {
  const p=validatePackage(raw),assets=Object.entries(p.assets),assetCharacters=assets.reduce((n,[,a])=>n+a.data.length,0);
  // PNG/JPEG already contain compressed pixels. Store them directly rather than gzip their Base64 JSON again.
  if(transport==='auto'&&assetCharacters>=64*1024&&assetCharacters<=LIMITS.clipboardBytes){
    if(assets.length>LIMITS.nodes)throw new Error('图片素材数量超过上限，请分批复制。');
    const meta={...p,assets:Object.create(null) as BridgePackage['assets']},files:Record<string,Uint8Array>=Object.create(null);let filenameCharacters=0;
    for(let i=0;i<assets.length;i++){
      const [id,asset]=assets[i],ext=asset.mime==='image/jpeg'?'jpg':'png',name=`images/${i}.${ext}`;
      meta.assets[id]={...asset,data:name};files[name]=fromBase64(asset.data);filenameCharacters+=name.length;
    }
    const json=jsonBytes(meta);
    // Preserve the old expanded JSON budget even though PNG bytes now travel outside the JSON.
    if(json.length+assetCharacters-filenameCharacters>LIMITS.jsonBytes)throw new Error('图层数据过大，请分批复制。');
    files[MANIFEST]=gzipSync(json,{level:6});
    const stored=zipSync(files,{level:0});
    if(IMAGE_PREFIX.length+4*Math.ceil(stored.length/3)<=LIMITS.clipboardBytes)return clipboard(IMAGE_PREFIX,stored);
    // Highly compressible PNG metadata can make legacy smaller; retain that valid transfer path.
  }
  return clipboard(PREFIX,gzipSync(jsonBytes(p),{level:6}));
}
function boundedGunzip(compressed:Uint8Array):Uint8Array {
  const chunks:Uint8Array[]=[];let total=0;
  const decoder=new Gunzip((chunk)=>{total+=chunk.length;if(total>LIMITS.jsonBytes)throw new Error('解压后的数据超过安全上限。');chunks.push(chunk);});
  const step=4096;
  for(let i=0;i<compressed.length;i+=step)decoder.push(compressed.subarray(i,i+step),i+step>=compressed.length);
  const data=new Uint8Array(total);let offset=0;for(const c of chunks){data.set(c,offset);offset+=c.length;}
  return data;
}
function decodeImages(bytes:Uint8Array):BridgePackage {
  if(bytes.length<22)throw new Error('剪贴板图层包不完整。');
  const sizes=new Map<string,number>();let storedBytes=0;
  const files=unzipSync(bytes,{filter:file=>{
    if(sizes.has(file.name)||sizes.size>=LIMITS.nodes+1)throw new Error('图层包包含重复或过多条目。');
    if(file.name!==MANIFEST&&!imageFilename(file.name))throw new Error('图层包包含未知条目。');
    // Accept stored entries only. Untrusted ZIP size fields never trigger an inflate allocation.
    if(file.compression!==0||file.size!==file.originalSize||file.size<=0)throw new Error('图层包编码方式无效。');
    storedBytes+=file.size;if(storedBytes>bytes.length)throw new Error('图层包条目尺寸无效。');
    sizes.set(file.name,file.size);return true;
  }});
  for(const [name,size] of sizes)if(files[name]?.length!==size)throw new Error('图层包条目被截断。');
  if(!files[MANIFEST])throw new Error('图层包缺少图层信息。');
  const json=boundedGunzip(files[MANIFEST]),raw=JSON.parse(strFromU8(json));checkTree(raw);
  const parsed=packageSchema.safeParse(raw);
  if(!parsed.success)throw new Error(`图层数据格式不完整：${parsed.error.issues[0]?.path.join('.')||'根节点'}。`);
  const p=parsed.data,used=new Set([MANIFEST]);let expanded=json.length;
  if(Object.keys(p.assets).length>LIMITS.nodes)throw new Error('图片素材数量超过上限，请分批复制。');
  for(const asset of Object.values(p.assets)){
    const name=asset.data;
    if(!imageFilename(name)||!files[name])throw new Error('图层包缺少图片素材。');
    expanded+=4*Math.ceil(files[name].length/3)-name.length;
    if(expanded>LIMITS.jsonBytes)throw new Error('展开后的图层数据超过安全上限。');
    used.add(name);
  }
  if(used.size!==sizes.size)throw new Error('图层包含有未引用的数据。');
  for(const asset of Object.values(p.assets))asset.data=toBase64(files[asset.data]);
  return validatePackage(p);
}
export function decodePackage(text:string):BridgePackage {
  if(text.length>LIMITS.clipboardBytes)throw new Error(`剪贴板数据超过 ${Math.round(LIMITS.clipboardBytes/(1024*1024))} MB，请分批复制。`);
  if(text.startsWith(IMAGE_PREFIX))return decodeImages(fromBase64(text.slice(IMAGE_PREFIX.length)));
  if(/^RELAY\/[0-9]+:/.test(text)&&!text.startsWith(PREFIX))throw new Error('剪贴板使用了较新的 Ps Bridge 格式，请更新两端插件后重新复制。PS 安装包可在即时设计面板底部下载。');
  if(!text.startsWith(PREFIX))throw new Error('请先在 Ps Bridge 插件中复制图层。此内容不是 Ps Bridge 数据。');
  return validatePackage(JSON.parse(strFromU8(boundedGunzip(fromBase64(text.slice(PREFIX.length))))));
}
export function unsupported(node:BridgeNode,code:string,message:string):Issue { return issue(node,code,message); }
export function assertNoErrors(issues:Issue[]) {
  const errors=issues.filter(i=>i.severity==='error');
  if(errors.length)throw new ConversionError(issues);
}
export class ConversionError extends Error {
  constructor(public issues:Issue[]){super(`有 ${issues.filter(i=>i.severity==='error').length} 项内容无法保持可编辑。请查看转换报告。`);this.name='ConversionError';}
}
// Thrown between host steps (never inside an unresumable native call). Callers
// must finish their rollback/cleanup before reporting the cancellation.
export class OperationCancelled extends Error {
  constructor(message='已取消本次操作。'){super(message);this.name='OperationCancelled';}
}
