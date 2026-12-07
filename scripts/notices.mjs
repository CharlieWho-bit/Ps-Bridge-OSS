import {readFile,writeFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const names=['@kayahr/text-encoding','base64-js','fast-png','fflate','iobuffer','svgpath','zod'];
let output='# Third-party notices\n\nRuntime dependency licenses for Ps Bridge.\n\n';
for(const name of names){
  const folder=path.join(root,'node_modules',name),pkg=JSON.parse(await readFile(path.join(folder,'package.json'),'utf8'));
  const file=(await readdir(folder)).find(n=>/^licen[sc]e(?:\.md|\.txt)?$/i.test(n));
  if(!file)throw new Error(`Missing license: ${name}`);
  output+=`## ${name} ${pkg.version}\n\n${pkg.license}\n\n\`\`\`text\n${await readFile(path.join(folder,file),'utf8')}\n\`\`\`\n\n`;
}
await writeFile(path.join(root,'THIRD_PARTY_NOTICES.md'),output);
