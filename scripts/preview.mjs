import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const server=http.createServer(async(req,res)=>{
  if(req.url?.split('?')[0]!=='/'){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end(await readFile(path.join(root,'dist/preview/index.html')));
});
server.listen(4317,'127.0.0.1',()=>console.log('UI preview: http://127.0.0.1:4317 (development only; plugins need no server)'));
