import { execFile } from 'node:child_process';
import { copyFile, readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { zipSync, unzipSync } from 'fflate';
import PluginPackageCommand from '@adobe/uxp-devtools-core/src/core/client/plugin/actions/PluginPackageCommand.js';
import { createHash } from 'node:crypto';
import { transform } from 'esbuild';
import { parse } from 'acorn';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {version}=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
const hashes=[];
const output=process.env.PS_BRIDGE_PACKAGE_DIR||path.join(root,'release');
await mkdir(output,{recursive:true});
const stage=await mkdtemp(path.join(tmpdir(),'ps-bridge-package-'));
try{
  const buildRelease=async (installer='')=>{
    await promisify(execFile)(process.execPath,[path.join(root,'scripts/build.mjs')],{
      env:{...process.env,PS_BRIDGE_BUILD_DIR:stage,PS_BRIDGE_MINIFY_JSD_UI:'1',PS_BRIDGE_STAGED_CCX:installer},
    });
  };
  await buildRelease();

  const folder=path.join(stage,'photoshop');
  for(const file of ['LICENSE','THIRD_PARTY_NOTICES.md']){
    await copyFile(path.join(root,file),path.join(folder,file));
  }
  const manifestPath=path.join(folder,'manifest.json');
  const ps=JSON.parse(await readFile(manifestPath,'utf8'));
  // Run Adobe's offline packager without starting a UXP host connection.
  const command=new PluginPackageCommand(null,{manifest:manifestPath,apps:['PS'],packageDir:stage});
  const [result]=await command.package();
  if(!result?.success)throw result?.error||new Error('Photoshop packaging failed');
  const bytes=await readFile(path.join(stage,`${ps.id}_PS.ccx`));
  const files=unzipSync(bytes);
  const allowed=['manifest.json','index.html','main.js','LICENSE','THIRD_PARTY_NOTICES.md','plugin.png','plugin@2x.png','panel.png','panel@2x.png'];
  if(Object.keys(files).length!==allowed.length)throw new Error('Unexpected Photoshop package contents');
  for(const name of allowed){
    if(!files[name]||!(await readFile(path.join(folder,name))).equals(files[name])){
      throw new Error('Photoshop package mismatch: '+name);
    }
  }
  // Embed exactly the installer emitted beside the upload ZIP.
  if(process.env.PS_BRIDGE_PUBLIC_DOWNLOAD!=='0'){
    await buildRelease(path.join(stage,`${ps.id}_PS.ccx`));
  }
  await writePackage(`Ps Bridge-Photoshop-${version}.ccx`,bytes);
  const jsFolder=path.join(stage,'jsdesign');
  const manifest=await readFile(path.join(jsFolder,'manifest.json'));
  const entries=JSON.parse(manifest.toString());
  if(entries.main!=='code.js'||entries.ui!=='ui.html')throw new Error('Unexpected jsDesign manifest entry points');
  const {code}=await transform(await readFile(path.join(jsFolder,'code.js'),'utf8'),{
    loader:'js',minifyWhitespace:true,minifyIdentifiers:true,
  });
  const license=await readFile(path.join(root,'LICENSE'),'utf8');
  const notices=await readFile(path.join(root,'THIRD_PARTY_NOTICES.md'),'utf8');
  const licensedCode=`/*!
${license}
${notices}
*/
${code}`;
  parse(licensedCode,{ecmaVersion:2015,sourceType:'script'});
  await writeArchive(`Ps Bridge-jsDesign-${version}.zip`,{
    'manifest.json':manifest,
    'code.js':Buffer.from(licensedCode),
    'ui.html':await readFile(path.join(jsFolder,'ui.html')),
    'icon.png':await readFile(path.join(root,'icon.png')),
    'cover.png':await readFile(path.join(root,'cover.png')),
  });
}finally{
  await rm(stage,{recursive:true,force:true});
}
await writeFile(path.join(output,'SHA256SUMS.txt'),hashes.join('\n')+'\n');

async function writeArchive(name,files){
  await writePackage(name,zipSync(files,{level:6}));
}

async function writePackage(name,bytes){
  await writeFile(path.join(output,name),bytes);
  hashes.push(createHash('sha256').update(bytes).digest('hex')+'  '+name);
  console.log(path.join(output,name));
}
