import { build } from 'esbuild';
import { copyFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const out=process.env.PS_BRIDGE_BUILD_DIR||path.join(root,'dist');
const {version}=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
await Promise.all(['jsdesign','photoshop','preview'].map(d=>mkdir(path.join(out,d),{recursive:true})));
const template=(await readFile(path.join(root,'src/ui/panel.html'),'utf8')).replace('{{VERSION}}',version);
const css=await readFile(path.join(root,'src/ui/panel.css'),'utf8');
// jsDesign's plugin sandbox rejects optional chaining. Downlevel dependencies as well as our source.
const bundle=async(entry,options={})=>{
  const code=(await build({entryPoints:[path.join(root,entry)],bundle:true,write:false,format:'iife',target:'es2017',legalComments:'eof',logLevel:'warning',...options})).outputFiles[0].text;
  // Gate every build, including `npm run package`, on the shipped syntax level.
  parse(code,{ecmaVersion:2017,sourceType:'script'});
  return code;
};
const minifyRelease=process.env.PS_BRIDGE_MINIFY_JSD_UI==='1';
const ui=await bundle('src/ui/jsdesign.ts',{minifyWhitespace:minifyRelease,minifyIdentifiers:minifyRelease,define:{__PS_BRIDGE_VERSION__:JSON.stringify(version)}});
const mirror=process.env.PS_BRIDGE_DOWNLOAD_URL;
let downloadUrl='';
if(mirror){
  const url=new URL(mirror);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash){
    throw new Error('Use a public HTTPS download URL without credentials, query or fragment.');
  }
  downloadUrl=url.href.replaceAll('&','&amp;').replaceAll('<','&lt;');
}
const installerPath=process.env.PS_BRIDGE_STAGED_CCX;
const installer=installerPath ? (await readFile(installerPath)).toString('base64') : '';
const downloadLinks=installer ? `<div class="download-links">
  <a id="ps-download" download="Ps-Bridge.ccx" href="data:application/octet-stream;base64,${installer}">下载 PS 插件</a>
  <button id="ps-install" aria-controls="ps-guide" aria-expanded="false">安装教程</button>
</div>` : `<details class="download-links">
  <summary>PS 插件安装说明</summary>
  <p>双击发行包中的 .ccx 文件，在 Creative Cloud 中完成安装。打开 Photoshop，在「插件」菜单中选择 Ps Bridge。</p>
</details>`;
const guide=installer ? `<div id="ps-guide" class="help" hidden>
  <p>双击下载的 Ps-Bridge.ccx，通过 Creative Cloud 安装，再从 Photoshop 26.0 及以上版本的「插件」菜单打开 Ps Bridge。</p>
  ${downloadUrl ? `<p>下载列表里没有文件？复制备用链接，在浏览器地址栏打开。</p>
  <button id="ps-copy-url" class="text-button">复制备用链接</button>
  <span id="ps-url-status" role="status"></span>
  <textarea id="ps-url" aria-label="PS 插件备用下载链接" rows="3" readonly hidden>${downloadUrl}</textarea>` : '<p>若下载受到限制，请使用双端安装包中的 Photoshop 安装文件。</p>'}
</div>` : '';
const jsTemplate=template.replace('<!--JSD_DOWNLOAD-->',downloadLinks).replace('<!--JSD_GUIDE-->',()=>guide);
const jsHtml=jsTemplate.replace('<html lang="zh-CN">','<html lang="zh-CN" data-ps-bridge-plugin-id="{{PS_BRIDGE_PLUGIN_ID}}" data-ps-bridge-channel="{{PS_BRIDGE_CHANNEL}}">').replace('/*PANEL_CSS*/',css).replace('/*PANEL_SCRIPT*/',()=>ui.replaceAll('</script','<\\/script'));
const jsRuntime=await bundle('src/jsdesign/runtime.ts',{target:'es2015'});
const jsBootstrap=await bundle('src/jsdesign/main.ts',{target:'es2015',define:{__html__:JSON.stringify(jsHtml)}});
const jsMain=`function __psBridgeInitialize__(channel) {\n${jsRuntime}\n}\n${jsBootstrap}`;
parse(jsMain,{ecmaVersion:2015,sourceType:'script'});
await writeFile(path.join(out,'jsdesign/code.js'),jsMain);
await writeFile(path.join(out,'jsdesign/ui.html'),jsHtml);
await writeFile(path.join(out,'jsdesign/manifest.json'),JSON.stringify({name:'Ps Bridge',id:'relay-design-bridge-jsdesign',api:'1.0.0',main:'code.js',ui:'ui.html',editorType:['design']},null,2));
for(const icon of ['plugin.png','plugin@2x.png','panel.png','panel@2x.png']){
  await copyFile(path.join(root,'src/photoshop',icon),path.join(out,'photoshop',icon));
}
const psMain=await bundle('src/photoshop/main.ts',{minifyWhitespace:minifyRelease,minifyIdentifiers:minifyRelease,external:['photoshop','uxp'],platform:'browser',define:{__PS_BRIDGE_VERSION__:JSON.stringify(version)}});
await writeFile(path.join(out,'photoshop/main.js'),psMain);
const psHtml=template.replace('/*PANEL_CSS*/',css).replace('<script>/*PANEL_SCRIPT*/</script>','<script src="main.js"></script>');
await writeFile(path.join(out,'photoshop/index.html'),psHtml);
await writeFile(path.join(out,'photoshop/manifest.json'),JSON.stringify({manifestVersion:5,icons:[{path:'plugin.png',width:24,height:24,scale:[1,2],species:['pluginList']}],id:'com.relay.design-bridge',name:'Ps Bridge',version,main:'index.html',host:{app:'PS',minVersion:'26.0.0',data:{apiVersion:2,loadEvent:'use'}},requiredPermissions:{clipboard:'readAndWrite',localFileSystem:'plugin'},entrypoints:[{type:'panel',icons:[{path:'panel.png',width:23,height:23,scale:[1,2],species:['toolbar']}],id:'relayPanel',label:{default:'Ps Bridge'},minimumSize:{width:260,height:440},preferredDockedSize:{width:300,height:640},preferredFloatingSize:{width:352,height:660}},{type:'command',id:'copySelection',label:{default:'Ps Bridge · 复制选中内容'}},{type:'command',id:'pasteBridgeContent',label:{default:'Ps Bridge · 粘贴桥接内容'}}]},null,2));
const demo=await bundle('src/ui/demo.ts',{define:{__PS_BRIDGE_VERSION__:JSON.stringify(version)}});
const preview=jsTemplate.replace('/*PANEL_CSS*/',css).replace('/*PANEL_SCRIPT*/',()=>demo);
await writeFile(path.join(out,'preview/index.html'),preview);
console.log('Built jsDesign plugin, Photoshop UXP plugin and local UI preview.');
