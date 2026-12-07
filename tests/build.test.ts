import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { unzipSync } from 'fflate';
import { fileURLToPath } from 'node:url';
import { decodePackage, encodePackage, fromBase64, toBase64 } from '../src/shared/protocol';
import { JSDOM } from 'jsdom';
import { node, pkg, text, noiseAsset } from './fixtures';
import { readAsset } from '../src/shared/pixels';

async function until(check:()=>boolean){
  for(let i=0;i<200;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,5));}
  assert.ok(check(),'UI operation did not finish');
}

const root=fileURLToPath(new URL('../',import.meta.url));
const run=promisify(execFile);
const photoshopDir=process.env.PS_BRIDGE_TEST_PS_DIR||join(root,'dist/photoshop');
const stagedJsDesign=process.env.PS_BRIDGE_TEST_JSD_DIR;
const jsDesignDir=stagedJsDesign||join(root,'dist/jsdesign');
const readJsDesign=(name:string)=>readFile(join(jsDesignDir,name),'utf8');
before(async()=>{if(!stagedJsDesign)await run(process.execPath,['scripts/build.mjs'],{cwd:root});});

test('jsDesign main parses as ES2015; PS and browser panels parse as ES2017',async()=>{
  for(const file of ['dist/jsdesign/code.js','dist/photoshop/main.js']){
    const code=file.includes('jsdesign')?await readJsDesign('code.js'):await readFile(join(photoshopDir,'main.js'),'utf8');
    assert.doesNotThrow(()=>parse(code,{ecmaVersion:file.includes('jsdesign')?2015:2017,sourceType:'script'}),file);
  }
  for(const file of ['dist/jsdesign/ui.html','dist/preview/index.html']){
    const html=file.includes('jsdesign')?await readJsDesign('ui.html'):await readFile(root+file,'utf8');
    for(const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)){
      assert.doesNotThrow(()=>parse(script[1],{ecmaVersion:2017,sourceType:'script'}),file);
    }
  }
});

test('Photoshop manifest paste command dispatches clipboard text without a panel click',async()=>{
  const dir=photoshopDir;
  const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  const entry=manifest.entrypoints.find((item:any)=>item.id==='pasteBridgeContent');
  assert.equal(entry?.type,'command');
  const dom=new JSDOM(await readFile(join(dir,'index.html'),'utf8'),{url:'https://ps-bridge.test',runScripts:'outside-only'});
  try{
    let commands:Record<string,()=>Promise<void>>={},nativeText='not a bridge package';
    const reads:string[]=[];
    const modules={photoshop:{app:{documents:[]},action:{addNotificationListener(){}}},uxp:{entrypoints:{setup(options:any){commands=options.commands;}}}};
    Object.assign(dom.window,{require:(name:keyof typeof modules)=>modules[name]});
    Object.defineProperty(dom.window.navigator,'clipboard',{value:{
      async getContent(){reads.push('getContent');return {'text/plain':nativeText};},
      async readText(){reads.push('readText');return 'not a bridge package';},
    }});
    dom.window.eval(await readFile(join(dir,'main.js'),'utf8'));
    await commands[entry.id]();
    assert.deepEqual(reads,['getContent']);
    assert.equal(dom.window.document.querySelector('#receipt-title')?.textContent,'操作未完成');
    assert.match(dom.window.document.querySelector('#status')?.textContent??'',/请先在 Ps Bridge 插件中复制图层/);
    nativeText='';
    await commands[entry.id]();
    assert.deepEqual(reads,['getContent','getContent','readText']);
  }finally{dom.window.close();}
});

test('complete jsDesign entry starts without Node or dynamic code and responds to ready',async()=>{
  const messages:any[]=[],events:string[]=[];let shown=false;
  const jsDesign:any={currentPage:{selection:[]},ui:{postMessage:(m:any)=>messages.push(m)},
    showUI:(html:string,options:any)=>{assert.ok(html.includes('id="copy-label"'));assert.equal(options.width,352);shown=true;},
    on:(event:string)=>events.push(event)};
  const code=await readJsDesign('code.js');
  vm.runInNewContext(code,{jsDesign,btoa,atob},{timeout:5000,contextCodeGeneration:{strings:false,wasm:false}});
  assert.equal(shown,true);assert.ok(events.includes('selectionchange'));
  assert.equal(typeof jsDesign.ui.onmessage,'function');
  messages.length=0;await jsDesign.ui.onmessage({type:'ready'});
  assert.equal(messages.length,1);
  const {channel,...selection}=messages[0];
  assert.match(channel,/^[0-9a-z]+$/);
  assert.deepEqual(JSON.parse(JSON.stringify(selection)),{type:'selection',count:0,name:'未选择图层',host:'jsdesign'});
});

test('jsDesign opens and copies in an ES2017 sandbox without newer browser globals',async()=>{
  const messages:any[]=[],calls:string[]=[];
  const page:any={selection:[],children:[]};
  const vector:any={id:'v',name:'测试菱形',parent:page,type:'VECTOR',width:100,height:80,visible:true,opacity:1,blendMode:'NORMAL',relativeTransform:[[1,0,10],[0,1,20]],absoluteTransform:[[1,0,10],[0,1,20]],fills:[{type:'SOLID',color:{r:.2,g:.4,b:.8}}],strokes:[],effects:[],vectorPaths:[{data:'M50 0L100 40L50 80L0 40Z',windingRule:'NONZERO'}]};
  page.selection=[vector];page.children=[vector];
  const jsDesign:any={currentPage:page,ui:{postMessage:(m:any)=>messages.push(m)},
    showUI:()=>calls.push('showUI'),on:()=>calls.push('initialize')};
  const code=await readJsDesign('code.js');
  const sandbox:any={jsDesign,BigInt:undefined,BigInt64Array:undefined,BigUint64Array:undefined,globalThis:undefined,TextEncoder:undefined,TextDecoder:undefined,btoa:undefined,atob:undefined};
  vm.runInNewContext('Object.fromEntries=undefined;Array.prototype.flatMap=undefined;\n'+code,sandbox,{timeout:5000,contextCodeGeneration:{strings:false,wasm:false}});
  assert.equal(calls[0],'showUI');
  await jsDesign.ui.onmessage({type:'ready'});
  assert.ok(messages.some(m=>m.type==='selection'&&m.count===1));
  await jsDesign.ui.onmessage({type:'prepare-copy'});
  const copied=messages.find(m=>m.type==='copy-package');assert.ok(copied,JSON.stringify(messages));
  assert.equal(decodePackage(encodePackage(copied.package)).nodes[0].name,'测试菱形');
});

test('initialization failure keeps the panel open and replays an error on UI ready',async()=>{
  const messages:any[]=[],notifications:string[]=[],calls:string[]=[];
  const jsDesign:any={currentPage:{selection:[]},ui:{postMessage:(m:any)=>messages.push(m)},
    showUI:()=>calls.push('showUI'),on:()=>calls.push('initialize'),notify:(message:string)=>notifications.push(message)};
  const code=await readJsDesign('code.js');
  vm.runInNewContext(code,{jsDesign,Map:undefined,console:{error:()=>{}}},{timeout:5000,contextCodeGeneration:{strings:false,wasm:false}});
  assert.deepEqual(calls,['showUI']);
  messages.length=0;await jsDesign.ui.onmessage({type:'ready'});
  assert.equal(messages[0].type,'error');assert.match(messages[0].message,/Ps Bridge 启动失败/);
  assert.equal(notifications.length,1);
});

test('actual UI receives injected host selection events and copies the selected layer',async()=>{
  const events=new Map<string,()=>void>(),pending:Promise<unknown>[]=[],clipboard:string[]=[];
  const page:any={selection:[],children:[]};let html='',window:any,allowClipboardWrite=true;
  const jsDesign:any={currentPage:page,showUI:(value:string)=>{html=value;},
    on:(type:string,fn:()=>void)=>events.set(type,fn),ui:{postMessage:(message:any)=>{
      // Native bridges can inject a MessageEvent with a null source rather than
      // delivering a browser parent-window postMessage.
      if(window)window.dispatchEvent(new window.MessageEvent('message',{data:{pluginMessage:message},source:null}));
    }}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/ps-bridge-test'});window=dom.window;
  try {
    window.postMessage=(data:any)=>{pending.push(Promise.resolve(jsDesign.ui.onmessage(data.pluginMessage)));};
    Object.defineProperty(window.navigator,'clipboard',{value:{writeText:async(text:string)=>{if(!allowClipboardWrite)throw new Error('clipboard permission denied');clipboard.push(text);},readText:async()=>'invalid clipboard'}});
    for(const script of window.document.querySelectorAll('script'))window.eval(script.textContent);
    const copy=window.document.getElementById('copy');
    assert.equal(copy.disabled,false); // Clicking always re-reads the real jsDesign selection.
    const vector:any={id:'v',name:'用户选中的菱形',parent:page,type:'VECTOR',width:100,height:80,visible:true,opacity:1,blendMode:'NORMAL',relativeTransform:[[1,0,10],[0,1,20]],absoluteTransform:[[1,0,10],[0,1,20]],fills:[{type:'SOLID',color:{r:.2,g:.4,b:.8}}],strokes:[],effects:[],vectorPaths:[{data:'M50 0L100 40L50 80L0 40Z',windingRule:'NONZERO'}]};
    page.selection=[vector];page.children=[vector];events.get('selectionchange')!();
    assert.equal(window.document.getElementById('selection-name').textContent,vector.name);
    assert.equal(copy.disabled,false);
    window.dispatchEvent(new window.MessageEvent('message',{data:{pluginMessage:{type:'selection',count:'bad',name:'破损消息',host:'jsdesign'}},source:null}));
    const foreign=new JSDOM('');
    window.dispatchEvent(new window.MessageEvent('message',{data:{pluginMessage:{type:'selection',count:0,name:'其他窗口',host:'jsdesign',channel:'wrong-channel'},pluginId:'relay-design-bridge-jsdesign'},source:foreign.window}));foreign.window.close();
    assert.equal(window.document.getElementById('selection-name').textContent,vector.name);
    copy.click();await Promise.all(pending);await until(()=>clipboard.length===1);
    assert.equal(decodePackage(clipboard[0]).nodes[0].name,vector.name);
    assert.equal(window.document.getElementById('receipt-title').textContent,'已复制');
    const asset=noiseAsset();let nativeEncodes=0,removed=false;
    jsDesign.base64Encode=(bytes:Uint8Array)=>{nativeEncodes++;return toBase64(bytes);};
    const image={id:'image',name:'透明图片',type:'RECTANGLE',width:128,height:128,fills:[{type:'IMAGE'}],
      clone:()=>({exportAsync:async()=>fromBase64(asset.data),remove(){removed=true;}})};
    clipboard.length=0;page.selection=[image];page.children=[image];events.get('selectionchange')!();copy.click();
    await until(()=>clipboard.length===1);assert.ok(clipboard[0].startsWith('RELAY/2:'));
    const imagePackage=decodePackage(clipboard[0]);assert.equal(imagePackage.assets[imagePackage.nodes[0].asset!].data,asset.data);
    assert.equal(nativeEncodes,1);assert.equal(removed,true);
    allowClipboardWrite=false;clipboard.length=0;window.document.execCommand=()=>true;
    copy.click();await until(()=>window.document.getElementById('receipt-title').textContent==='数据已准备');
    assert.equal(clipboard.length,0);copy.focus();const manualCopy=new window.Event('copy',{cancelable:true});
    Object.defineProperty(manualCopy,'clipboardData',{value:{setData(type:string,value:string){assert.equal(type,'text/plain');clipboard.push(value);}}});
    window.document.dispatchEvent(manualCopy);assert.equal(window.document.getElementById('receipt-title').textContent,'已复制');
    assert.equal(decodePackage(clipboard[0]).nodes[0].name,image.name);allowClipboardWrite=true;
    // A host error after paste must return to an interactive state as well.
    window.document.getElementById('paste').click();await until(()=>window.document.getElementById('receipt-title').textContent==='操作未完成');
    assert.equal(window.document.getElementById('receipt-title').textContent,'操作未完成');
    assert.equal(copy.disabled,false);assert.equal(window.document.getElementById('paste').disabled,false);
    page.selection=[];events.get('selectionchange')!();assert.equal(copy.disabled,false);
    copy.click();await Promise.all(pending);await Promise.resolve();
    assert.match(window.document.getElementById('status').textContent,/请先选择/);
  } finally {dom.window.close();}
});

test('actual UI receives grandparent host messages through the jsDesign sandbox shim',async()=>{
  const pluginId='local-development-runtime-id',pending:Promise<unknown>[]=[],clipboard:string[]=[];
  const page:any={id:'page-1',selection:[],children:[]};let html='',uiWindow:any,hostWindow:any;
  const vector:any={id:'nested-v',name:'双层 iframe 中选中的图层',parent:page,type:'VECTOR',width:100,height:80,visible:true,opacity:1,blendMode:'NORMAL',relativeTransform:[[1,0,10],[0,1,20]],absoluteTransform:[[1,0,10],[0,1,20]],fills:[{type:'SOLID',color:{r:.2,g:.4,b:.8}}],strokes:[],effects:[],vectorPaths:[{data:'M50 0L100 40L50 80L0 40Z',windingRule:'NONZERO'}]};
  page.selection=[vector];page.children=[vector];
  const host:any={pluginId,currentPage:page,showUI:(value:string)=>{html=value;},on:()=>{},ui:{postMessage:(message:any)=>{
    if(uiWindow)uiWindow.dispatchEvent(new uiWindow.MessageEvent('message',{data:{pluginId,pluginMessage:message},source:hostWindow,origin:'https://js.design'}));
  }}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host},{timeout:5000});
  const dom=new JSDOM('<iframe id="shim"></iframe>',{runScripts:'outside-only',url:'https://js.design/f/test'});hostWindow=dom.window;
  try {
    const shim=hostWindow.document.getElementById('shim').contentWindow;
    const frame=shim.document.createElement('iframe');shim.document.body.appendChild(frame);uiWindow=frame.contentWindow;
    uiWindow.document.open();uiWindow.document.write(html);uiWindow.document.close();
    // The real shim forwards child envelopes, while the main host sends replies
    // directly to the grandchild. Use its runtime plugin ID routing as well.
    shim.postMessage=(data:any)=>{if(data.pluginId===pluginId)pending.push(Promise.resolve(host.ui.onmessage(data.pluginMessage)));};
    Object.defineProperty(uiWindow.navigator,'clipboard',{value:{writeText:async(value:string)=>clipboard.push(value)}});
    for(const script of uiWindow.document.querySelectorAll('script'))uiWindow.eval(script.textContent);
    await Promise.all(pending);
    assert.equal(uiWindow.document.getElementById('selection-name').textContent,vector.name);
    uiWindow.dispatchEvent(new uiWindow.MessageEvent('message',{data:{pluginId:'another-plugin',pluginMessage:{type:'selection',count:0,name:'其他插件',host:'jsdesign',channel:uiWindow.document.documentElement.getAttribute('data-ps-bridge-channel')}},source:hostWindow}));
    assert.equal(uiWindow.document.getElementById('selection-name').textContent,vector.name);
    const copy=uiWindow.document.getElementById('copy');assert.equal(copy.disabled,false);
    copy.click();await Promise.all(pending);await until(()=>clipboard.length===1);
    assert.equal(decodePackage(clipboard[0]).nodes[0].name,vector.name);
    assert.equal(uiWindow.document.getElementById('receipt-title').textContent,'已复制');
  } finally {dom.window.close();}
});

test('selection polling survives unavailable events, deduplicates updates and stops on close',async()=>{
  const messages:any[]=[],callbacks=new Map<number,()=>void>(),events=new Map<string,()=>void>();let serial=0;
  const page:any={id:'page-a',selection:[]};
  const host:any={currentPage:page,showUI:()=>{},ui:{postMessage:(m:any)=>messages.push(m)},on:(type:string,fn:()=>void)=>{
    if(type==='selectionchange'||type==='documentchange')throw new Error('模拟宿主未提供事件');events.set(type,fn);
  }};
  const sandbox={jsDesign:host,setTimeout:(fn:()=>void)=>{callbacks.set(++serial,fn);return serial;},clearTimeout:(id:number)=>callbacks.delete(id),console:{warn:()=>{}}};
  vm.runInNewContext(await readJsDesign('code.js'),sandbox,{timeout:5000});
  const tick=()=>{const [id,fn]=callbacks.entries().next().value!;callbacks.delete(id);fn();};
  messages.length=0;await host.ui.onmessage({type:'ready'});assert.equal(messages[messages.length-1].type,'selection');
  messages.length=0;tick();assert.equal(messages.length,0);
  page.selection=[{id:'new',name:'未触发事件的选区'}];tick();assert.equal(messages[messages.length-1].name,'未触发事件的选区');
  const count=messages.length;tick();assert.equal(messages.length,count);
  page.selection[0].name='同一图层重命名';tick();assert.equal(messages[messages.length-1].name,'同一图层重命名');
  host.currentPage={id:'page-b',selection:[]};events.get('currentpagechange')!();assert.equal(messages[messages.length-1].count,0);
  events.get('close')!();assert.equal(callbacks.size,0);
});

for(const change of ['duplicate-event','rename-and-reorder','actual-selection','selection-away-and-back','page-switch','missed-event'] as const)test(`jsDesign copy selection guard handles ${change} during asynchronous image export`,async()=>{
  const messages:any[]=[],events=new Map<string,()=>void>();let begin!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{begin=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const bytes=fromBase64(noiseAsset(1,1).data),page:any={id:'page-a',children:[],selection:[]};
  const image:any={id:'image',name:'图片',type:'RECTANGLE',width:1,height:1,parent:page,absoluteTransform:[[1,0,0],[0,1,0]],fills:[{type:'IMAGE'}],clone:()=>({relativeTransform:[],exportAsync:async()=>{begin();await gate;return bytes;},remove(){if(change!=='missed-event'){events.get('selectionchange')?.();events.get('documentchange')?.();}}})};
  const shape:any={id:'shape',name:'形状',type:'RECTANGLE',parent:page,width:10,height:10,absoluteTransform:[[1,0,10],[0,1,0]],fills:[]};page.children=[image,shape];page.selection=[image,shape];
  const host:any={currentPage:page,showUI(){},on:(e:string,fn:()=>void)=>events.set(e,fn),ui:{postMessage:(m:any)=>messages.push(m)}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host},{timeout:5000});
  const work=host.ui.onmessage({type:'prepare-copy'});await started;
  if(change==='duplicate-event'){for(let i=0;i<5;i++)events.get('selectionchange')?.();await host.ui.onmessage({type:'ready'});}
  else if(change==='rename-and-reorder'){page.selection=[shape,image];shape.name='重命名';events.get('selectionchange')?.();events.get('documentchange')?.();}
  else if(change==='actual-selection'){page.selection=[shape];events.get('selectionchange')?.();}
  else if(change==='selection-away-and-back'){page.selection=[shape];events.get('selectionchange')?.();page.selection=[image,shape];events.get('selectionchange')?.();}
  else if(change==='page-switch'){host.currentPage={id:'page-b',selection:[image,shape]};events.get('currentpagechange')?.();}
  else page.selection=[shape]; // Host failed to deliver its event; completion re-reads membership.
  release();await work;
  const success=change==='duplicate-event'||change==='rename-and-reorder';
  assert.equal(messages.some(m=>m.type==='copy-package'),success);assert.equal(messages.some(m=>m.type==='error'&&m.message.includes('选中内容发生变化')),!success);
  if(success)assert.equal(messages.find(m=>m.type==='copy-package').package.nodes.length,2);
});

test('shipped jsDesign paste creates a source-sized frame for loose PS layers and respects the unchecked option',async()=>{
  const p=pkg([node({id:'a',transform:[1,0,0,1,40,60]}),node({id:'b',transform:[1,0,0,1,100,120]})]);p.source='photoshop';
  p.sourceCanvases=[{id:'doc',name:'PS 原画布',width:1920,height:1080,left:0,top:0,nodeIds:['a','b']}];
  let html='',w:any;const created:any[]=[],events=new Map<string,()=>void>(),sent:any[]=[];
  const make=(type:string)=>{const n:any={type,children:[],resize(width:number,height:number){this.width=width;this.height=height;},appendChild(c:any){this.children.push(c);},remove(){}};created.push(n);return n;};
  const host:any={currentPage:{id:'page',selection:[],appendChild(){}},showUI:(s:string)=>{html=s;},on:(e:string,fn:()=>void)=>events.set(e,fn),viewport:{scrollAndZoomIntoView(){}},createFrame:()=>make('FRAME'),createVector:()=>make('VECTOR'),ui:{postMessage:(m:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{sent.push(data.pluginMessage);void host.ui.onmessage(data.pluginMessage);};Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>encodePackage(p)}});
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);const get=(id:string)=>w.document.getElementById(id);
    assert.equal(get('new-artboard').checked,true);get('paste').click();await until(()=>get('receipt-title').textContent==='已粘贴');
    assert.deepEqual(created.map(n=>n.type),['FRAME','VECTOR','VECTOR']);assert.equal(created[0].width,1920);assert.equal(created[0].height,1080);assert.equal(created[0].children.length,2);assert.deepEqual(JSON.parse(JSON.stringify(created[1].relativeTransform)),[[1,0,40],[0,1,60]]);
    assert.equal(sent.find(m=>m.type==='paste-package').newArtboard,true);assert.match(get('receipt-detail').textContent,/3 层/);
    get('new-artboard').checked=false;get('paste').click();await until(()=>created.length===5&&get('receipt-title').textContent==='已粘贴');assert.deepEqual(created.map(n=>n.type),['FRAME','VECTOR','VECTOR','VECTOR','VECTOR']);assert.equal(sent.filter(m=>m.type==='paste-package')[1].newArtboard,false);
  }finally{events.get('close')?.();w.close();}
});

test('shipped UI decodes a clipboard artboard with native image, text and vector children before host import',async()=>{
  const p=pkg([node({id:'board',type:'frame',paths:undefined,children:[
    node({id:'image',type:'image',paths:undefined,asset:'a'}),
    node({id:'text',type:'text',paths:undefined,text:text()}),node({id:'vector'})]})]);
  p.source='photoshop';p.assets.a=noiseAsset();assert.ok(encodePackage(p).startsWith('RELAY/2:'));
  let html='',w:any,readable=true;const created:any[]=[],sent:any[]=[],fonts:any[]=[],events=new Map<string,()=>void>();
  const make=(type:string)=>{const n:any={type,children:[],resize(width:number,height:number){this.width=width;this.height=height;},appendChild(c:any){this.children.push(c);c.parent=this;},remove(){this.removed=true;}};
    for(const method of ['setRangeFontName','setRangeFontSize','setRangeFills','setRangeLetterSpacing','setRangeLineHeight','setRangeTextDecoration'])n[method]=(...args:any[])=>{n[method+'Calls']??=[];n[method+'Calls'].push(args);};
    created.push(n);return n;};
  const page:any={selection:[],children:[],appendChild(n:any){this.children.push(n);}};
  const host:any={currentPage:page,showUI:(value:string)=>{html=value;},on:(event:string,fn:()=>void)=>events.set(event,fn),viewport:{scrollAndZoomIntoView(){}},
    listAvailableFontsAsync:async()=>['Regular','Bold'].map(style=>({fontName:{family:'Example Sans_family',style:'Example Sans-'+style}})),loadFontAsync:async(f:any)=>fonts.push(f),
    createFrame:()=>make('FRAME'),createRectangle:()=>make('RECTANGLE'),createText:()=>make('TEXT'),createVector:()=>make('VECTOR'),
    createImage:(bytes:Uint8Array)=>{assert.equal(bytes[0],137);return {hash:'png-hash'};},
    ui:{postMessage:(message:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:message}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{sent.push(data.pluginMessage);void host.ui.onmessage(data.pluginMessage);};
    Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>{if(!readable)throw new Error('keyboard paste required');return encodePackage(p);}}});
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);
    w.document.getElementById('paste').click();await until(()=>w.document.getElementById('receipt-title').textContent==='已粘贴');
    assert.ok(sent.some(m=>m.type==='paste-package'));assert.ok(!sent.some(m=>m.type==='paste'));
    assert.deepEqual(created.map(n=>n.type),['FRAME','RECTANGLE','TEXT','VECTOR']);
    assert.equal(created[0].children.length,3);assert.equal(created[1].fills[0].imageHash,'png-hash');
    assert.equal(created[2].characters,p.nodes[0].children[1].text!.characters);
    assert.deepEqual(JSON.parse(JSON.stringify(fonts)),[{family:'Example Sans',style:'Regular'},{family:'Example Sans',style:'Bold'}]);
    assert.equal(created[3].vectorPaths[0].data,p.nodes[0].children[2].paths![0].d);
    readable=false;w.document.getElementById('paste').click();
    await until(()=>w.document.getElementById('receipt-title').textContent==='请按 ⌘V 粘贴');
    const input=w.document.getElementById('paste-input');input.value=encodePackage(p);input.dispatchEvent(new w.Event('input'));
    await until(()=>w.document.getElementById('receipt-title').textContent==='已粘贴');
    assert.equal(input.value,'');assert.equal(created.length,8);assert.equal(page.selection[0].type,'FRAME');
  }finally{events.get('close')?.();dom.window.close();}
});

test('shipped jsDesign font prompt retries an empty service, filters a large catalog and resumes the intact artboard only after confirmation',async()=>{
  const p=pkg([node({id:'board',type:'frame',paths:undefined,children:[node({id:'image',type:'image',asset:'a',paths:undefined}),node({id:'text',type:'text',text:text(),paths:undefined}),node({id:'vector'})]})]);
  p.source='photoshop';p.assets.a=noiseAsset();
  p.nodes=p.nodes[0].children;p.sourceCanvases=[{id:'doc',name:'PS 画布',left:0,top:0,width:1920,height:1080,nodeIds:p.nodes.map(n=>n.id)}];
  let html='',w:any,discovery=0;const created:any[]=[],loads:any[]=[],sent:any[]=[],events=new Map<string,()=>void>(),diagnostics:string[]=[];
  const make=(type:string)=>{const n:any={type,children:[],resize(){},appendChild(c:any){this.children.push(c);},remove(){this.removed=true;}};
    for(const method of ['setRangeFontName','setRangeFontSize','setRangeFills','setRangeLetterSpacing','setRangeLineHeight','setRangeTextDecoration'])n[method]=()=>{};created.push(n);return n;};
  const host:any={currentPage:{selection:[],appendChild(){}},viewport:{scrollAndZoomIntoView(){}},showUI:(s:string)=>{html=s;},on:(event:string,fn:()=>void)=>events.set(event,fn),
    listAvailableFontsAsync:async()=>++discovery===1?[]:[...Array.from({length:1100},(_,i)=>({family:'Other '+i,style:'Regular'})),{family:'目标字体_family',style:'目标字体-Regular'}],loadFontAsync:async(f:any)=>loads.push(f),
    createFrame:()=>make('FRAME'),createRectangle:()=>make('RECTANGLE'),createText:()=>make('TEXT'),createVector:()=>make('VECTOR'),createImage:()=>({hash:'image'}),
    ui:{postMessage:(m:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{sent.push(data.pluginMessage);void host.ui.onmessage(data.pluginMessage);};
    Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>encodePackage(p),writeText:async(s:string)=>diagnostics.push(s)}});
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);
    const get=(id:string)=>w.document.getElementById(id);
    get('paste').click();await until(()=>get('receipt-title').textContent==='需要确认字体');
    assert.equal(created.length,0);assert.equal(loads.length,0);assert.equal(get('font-confirm').disabled,true);assert.match(get('font-hint').textContent,/没有可用字体/);
    get('font-retry').click();await until(()=>get('font-target-0')&&!get('font-target-0').disabled);assert.equal(discovery,2);
    assert.equal(created.length,0);assert.equal(get('copy').disabled,true);assert.equal(get('paste').disabled,true);
    get('font-diagnose').click();await until(()=>diagnostics.length===1);
    const diagnostic=JSON.parse(diagnostics[0]);assert.equal(diagnostic.availableCount,1101);assert.equal(diagnostic.unresolved.length,2);assert.ok(!diagnostics[0].includes(p.nodes[1].text!.characters));
    for(let i=0;i<2;i++){
      const picker=get('font-target-'+i),list=get('font-options-'+i);
      assert.equal(list.style.display,'none');picker.focus();assert.equal(list.style.display,'');
      assert.equal(picker.getAttribute('role'),'combobox');assert.equal(list.getAttribute('role'),'listbox');
      assert.ok(list.querySelectorAll('[data-font-id]').length<=100);assert.ok(list.querySelectorAll('[data-font-id]').length>0);
      assert.ok([...list.querySelectorAll('.font-group')].some(node=>node.textContent!.includes('全部字体')));
      picker.value='目标字体';picker.dispatchEvent(new w.Event('input'));
      const options=[...list.querySelectorAll('[data-font-id]')];assert.equal(options.length,1);
      options[0].click();assert.equal(picker.value,'目标字体 / Regular');assert.equal(list.style.display,'none');
      assert.equal(w.document.activeElement,picker);assert.equal(picker.getAttribute('aria-activedescendant'),null);
      if(i===0)assert.equal(get('font-confirm').disabled,true);
      picker.value='不存在';picker.dispatchEvent(new w.Event('input'));assert.equal(list.querySelectorAll('[data-font-id]').length,0);
      assert.match(get('font-results-'+i).textContent,/无匹配字体/);assert.equal(get('font-confirm').disabled,true); // typing invalidates the old pick
      picker.value='目标字体';picker.dispatchEvent(new w.Event('input'));list.querySelector('[data-font-id]')!.click(); // re-select after a failed query
    }
    assert.equal(get('font-confirm').disabled,false);assert.equal(created.length,0);
    events.get('selectionchange')?.();assert.equal(get('font-resolution').style.display,'');assert.equal(get('copy').disabled,true);
    get('font-confirm').click();await until(()=>get('receipt-title').textContent==='已粘贴');
    assert.deepEqual(created.map(n=>n.type),['FRAME','RECTANGLE','TEXT','VECTOR']);assert.equal(created[0].children.length,3);assert.equal(created[2].characters,p.nodes[1].text!.characters);assert.equal(loads.length,1);
    assert.equal(discovery,2);assert.match(get('report-items').textContent,/已确认替换/);
    assert.equal(Object.keys(JSON.parse(w.localStorage.getItem('psbridge.fontMappings.jsdesign'))).length,2);
    get('paste').click();await until(()=>created.length===8&&get('receipt-title').textContent==='已粘贴');assert.equal(get('font-resolution').style.display,'none');
    get('font-forget').click();assert.equal(w.localStorage.getItem('psbridge.fontMappings.jsdesign'),'{}');
    get('paste').click();await until(()=>get('receipt-title').textContent==='需要确认字体');get('font-cancel').click();await until(()=>get('receipt-title').textContent==='已取消');assert.equal(created.length,8);assert.equal(get('paste').disabled,false);
    assert.ok(sent.some(m=>m.type==='confirm-fonts'));assert.ok(sent.some(m=>m.type==='cancel-fonts'));
  }finally{events.get('close')?.();dom.window.close();}
});

test('shipped jsDesign cancellation during the UI decode window is honored before host import',async()=>{
  const p=pkg([node({id:'frame',type:'frame',paths:undefined,children:[node({id:'child'})]})]);
  let html='',w:any;const created:any[]=[],sent:any[]=[],clipboard:string[]=[],events=new Map<string,()=>void>();
  const make=(type:string)=>({type,children:[] as any[],removed:false,resize(){},appendChild(c:any){this.children.push(c);},remove(){this.removed=true;}});
  const host:any={currentPage:{id:'page',selection:[],appendChild(){}},showUI:(s:string)=>{html=s;},on:(e:string,fn:()=>void)=>events.set(e,fn),viewport:{scrollAndZoomIntoView(){}},
    createFrame:()=>{const n=make('FRAME');created.push(n);return n;},createVector:()=>{const n=make('VECTOR');created.push(n);return n;},
    listAvailableFontsAsync:async()=>[],ui:{postMessage:(m:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{const m=data.pluginMessage;sent.push(m);void host.ui.onmessage(m);};
    Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>encodePackage(p),writeText:async(value:string)=>clipboard.push(value)}});
    // Hold the UI's 0ms yield so the cancel can arrive before the host sees the package.
    const held:Array<()=>void>=[],realSetTimeout=w.setTimeout.bind(w);
    w.setTimeout=((fn:any,ms?:number,...args:any[])=>{if(ms===0){held.push(()=>fn(...args));return 0;}return realSetTimeout(fn,ms,...args);}) as any;
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);
    const get=(id:string)=>w.document.getElementById(id);
    get('paste').click();
    for(let i=0;i<50&&held.length===0;i++)await Promise.resolve();
    assert.equal(held.length,1,'UI decode must be pending before the host receives paste-package');
    assert.equal(get('operation-actions').style.display,'');assert.equal(get('cancel-operation').disabled,false);
    get('cancel-operation').click();
    const opId=sent.find(m=>m.type==='cancel-operation').operationId;
    assert.ok(opId);
    for(const task of held.splice(0))task();
    await until(()=>get('receipt-title').textContent==='已取消');
    assert.equal(created.length,0);assert.ok(!sent.some(m=>m.type==='complete'));
    assert.ok(sent.some(m=>m.type==='paste-package'&&m.operationId===opId));
    assert.equal(get('paste').disabled,false);
  }finally{events.get('close')?.();dom.window.close();}
});

test('shipped jsDesign cancel after export skips writing the prepared clipboard payload',async()=>{
  const page:any={id:'page',children:[]};
  const vector:any={id:'v',name:'vector',parent:page,type:'VECTOR',width:100,height:80,visible:true,opacity:1,blendMode:'NORMAL',relativeTransform:[[1,0,0],[0,1,0]],absoluteTransform:[[1,0,0],[0,1,0]],fills:[{type:'SOLID',color:{r:.2,g:.4,b:.8}}],strokes:[],effects:[],vectorPaths:[{data:'M0 0L100 0L100 80Z',windingRule:'NONZERO'}]};
  page.selection=[vector];page.children=[vector];
  let html='',w:any;const sent:any[]=[],written:string[]=[],events=new Map<string,()=>void>();
  const host:any={currentPage:page,showUI:(s:string)=>{html=s;},on:(e:string,fn:()=>void)=>events.set(e,fn),viewport:{scrollAndZoomIntoView(){}},ui:{postMessage:(m:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{const m=data.pluginMessage;sent.push(m);void host.ui.onmessage(m);};
    Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async(value:string)=>{written.push(value);}}});
    const held:Array<()=>void>=[],realSetTimeout=w.setTimeout.bind(w);
    w.setTimeout=((fn:any,ms?:number,...args:any[])=>{if(ms===0){held.push(()=>fn(...args));return 0;}return realSetTimeout(fn,ms,...args);}) as any;
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);
    const get=(id:string)=>w.document.getElementById(id);
    get('copy').click();
    for(let i=0;i<50&&held.length===0;i++)await Promise.resolve();
    assert.equal(held.length,1,'UI encode must be pending');
    assert.equal(get('cancel-operation').disabled,false);
    get('cancel-operation').click();
    for(const task of held.splice(0))task();
    await until(()=>get('receipt-title').textContent==='已取消');
    assert.equal(written.length,0);assert.equal(get('copy').disabled,false);
  }finally{events.get('close')?.();dom.window.close();}
});

test('shipped jsDesign cancellation stops between host steps, rolls back and reports one sanitized operation',async()=>{
  const p=pkg([node({id:'board',type:'frame',paths:undefined,children:[node({id:'a'}),node({id:'b'})]})]);
  let html='',w:any,opId='';const created:any[]=[],sent:any[]=[],events=new Map<string,()=>void>(),clipboard:string[]=[];
  const make=(type:string)=>({type,children:[] as any[],removed:false,resize(){},appendChild(c:any){this.children.push(c);},remove(){this.removed=true;}});
  const host:any={currentPage:{id:'page',selection:[],appendChild(){}},showUI:(s:string)=>{html=s;},on:(e:string,fn:()=>void)=>events.set(e,fn),
    viewport:{scrollAndZoomIntoView(){}},
    createFrame:()=>{const n=make('FRAME');created.push(n);if(created.length===1){assert.equal(w.document.getElementById('operation-actions').style.display,'');w.document.getElementById('cancel-operation').click();}return n;},
    createVector:()=>{const n=make('VECTOR');created.push(n);return n;},
    ui:{postMessage:(m:any)=>{if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));}}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(data:any)=>{const m=data.pluginMessage;sent.push(m);if(m.type==='paste-package')opId=m.operationId;void host.ui.onmessage(m);};
    Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>encodePackage(p),writeText:async(value:string)=>clipboard.push(value)}});
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent);
    const get=(id:string)=>w.document.getElementById(id);
    get('paste').click();await until(()=>get('receipt-title').textContent==='已取消');
    assert.ok(opId);assert.ok(sent.some(m=>m.type==='cancel-operation'&&m.operationId===opId));
    assert.equal(created.length,1);assert.ok(created.every(n=>n.removed));assert.ok(!sent.some(m=>m.type==='complete'));
    assert.equal(get('font-resolution').style.display,'none');assert.equal(get('paste').disabled,false);
    // A late duplicate result from the finished operation must not rewrite the receipt.
    w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:{type:'complete',count:9,issues:[],operationId:opId}}}));
    await Promise.resolve();assert.equal(get('receipt-title').textContent,'已取消');
    get('operation-diagnose').click();await until(()=>clipboard.length===1&&get('diagnostic-status').textContent.includes('操作诊断'));
    const report=JSON.parse(clipboard[0]);
    assert.equal(report.kind,'operation');assert.equal(report.operationId,opId);assert.equal(report.outcome,'cancelled');
    assert.equal(report.privacy,'no-design-content');
    assert.ok(report.phases.host.stages.length>0);assert.ok(report.phases.ui&&report.phases.ui.stages.some((s:any)=>s.stage==='ui:decode'));
    assert.ok(report.phases.host.stages.some((s:any)=>s.stage==='host:rollback'));
    assert.ok(!clipboard[0].includes('"board"')&&!clipboard[0].includes('矢量'));
  }finally{events.get('close')?.();dom.window.close();}
});
test('shipped Photoshop font confirmation creates editable rich text with the confirmed PostScript face',async()=>{
  const p=pkg([node({type:'text',paths:undefined,text:text()})]),created:any[]=[],descriptors:any[]=[],history:any[]=[];
  const doc:any={id:1,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[],createTextLayer:async(o:any)=>{created.push(o);const layer={id:created.length,name:o.name};doc.layers.unshift(layer);doc.activeLayers=[layer];return layer;}};
  const ps:any={app:{documents:[doc],activeDocument:doc,fonts:[{family:'Installed',style:'Regular',postScriptName:'Installed-Regular'}],SolidColor:class {rgb:any={};}},constants:{},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async(...args:any[])=>history.push(args)}})},
    action:{addNotificationListener(){},batchPlay:async(ds:any[])=>{descriptors.push(...ds);return ds.map(()=>({}));}},imaging:{}};
  const dom=new JSDOM(await readFile(join(photoshopDir,'index.html'),'utf8'),{runScripts:'outside-only'}),w=dom.window as any;
  try{
    w.require=(name:string)=>name==='photoshop'?ps:{entrypoints:{setup(){}}};Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>encodePackage(p)}});
    w.eval(await readFile(join(photoshopDir,'main.js'),'utf8'));const get=(id:string)=>w.document.getElementById(id);
    get('paste').click();await until(()=>get('receipt-title').textContent==='需要确认字体');assert.equal(created.length,0);assert.equal(history.length,0);
    for(let i=0;i<2;i++){const picker=get('font-target-'+i);picker.focus();picker.value='Installed';picker.dispatchEvent(new w.Event('input'));const option=picker.parentElement!.querySelector('[data-font-id]');assert.ok(option);option.click();assert.equal(picker.value,'Installed / Regular');}
    get('font-confirm').click();await until(()=>get('receipt-title').textContent==='已粘贴');
    assert.equal(created[0].fontName,'Installed-Regular');assert.equal(created[0].contents,p.nodes[0].text!.characters);
    const ranges=descriptors.find(d=>d.to?.textStyleRange)?.to.textStyleRange;assert.equal(ranges.length,2);assert.ok(ranges.every((r:any)=>r.textStyle.fontPostScriptName==='Installed-Regular'));assert.deepEqual(history,[[1,true]]);
  }finally{w.close();}
});

test('UI startup timeout is explicit, copy remains available and a late reply restores the state',async()=>{
  const channel='test-channel';
  const html=(await readJsDesign('ui.html')).replace('{{PS_BRIDGE_CHANNEL}}',channel);
  const dom=new JSDOM(html,{runScripts:'outside-only'}),w=dom.window;
  const callbacks=new Map<number,()=>void>();let serial=0,ready=0;
  try {
    w.setTimeout=((fn:()=>void)=>{callbacks.set(++serial,fn);return serial;}) as any;
    w.clearTimeout=(id:number)=>{callbacks.delete(id);};
    w.postMessage=(data:any)=>{if(data.pluginMessage.type==='ready')ready++;};
    for(const script of w.document.querySelectorAll('script'))w.eval(script.textContent!);
    while(callbacks.size){const [id,fn]=callbacks.entries().next().value!;callbacks.delete(id);fn();}
    assert.equal(ready,4);
    assert.equal(w.document.getElementById('selection-name')!.textContent,'尚未连接到即时设计');
    assert.equal((w.document.getElementById('copy') as HTMLButtonElement).disabled,false);
    w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:{type:'selection',count:1,name:'连接恢复后的图层',host:'jsdesign',channel}}}));
    assert.equal(w.document.getElementById('selection-name')!.textContent,'连接恢复后的图层');
    assert.equal(w.document.getElementById('receipt')!.style.display,'none');
  } finally {w.close();}
});

test('Photoshop panel fits shorter docked and floating workspaces',async()=>{
  const manifest=JSON.parse(await readFile(join(photoshopDir,'manifest.json'),'utf8'));
  const panel=manifest.entrypoints.find((e:any)=>e.type==='panel');
  assert.deepEqual(panel.minimumSize,{width:260,height:440});
  assert.deepEqual(panel.preferredDockedSize,{width:300,height:640});
  assert.deepEqual(panel.preferredFloatingSize,{width:352,height:660});
});

for(const clipboardAPI of ['modern','legacy'])test(`shipped Photoshop UI copies and pastes transparent image layers with ${clipboardAPI} clipboard`,async()=>{
  const pixels=[readAsset(noiseAsset(128,128,41)),readAsset(noiseAsset(128,128,42))],clipboard:string[]=[],imported:Uint8Array[]=[],history:any[]=[];
  const source=[{id:7,name:'透明图层 A',kind:'pixel',visible:true,opacity:100},{id:8,name:'透明图层 B',kind:'pixel',visible:true,opacity:50}];
  let id=10,disposed=0,writing=false,releaseWrite!:()=>void;
  const writeGate=new Promise<void>(resolve=>{releaseWrite=resolve;});
  const doc:any={id:1,width:400,height:400,mode:'RGB',bitsPerChannel:8,layers:[...source],activeLayers:[...source],
    createPixelLayer:async({name}:any)=>{const layer={id:++id,name,visible:true,boundsNoEffects:{left:0,top:0,right:128,bottom:128},scale:async()=>{},translate:async()=>{}};doc.layers.unshift(layer);doc.activeLayers=[layer];return layer;}};
  const ps:any={app:{documents:[doc],activeDocument:doc,fonts:[]},constants:{LayerKind:{NORMAL:'pixel'},AnchorPosition:{TOPLEFT:'topLeft'}},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async(...args:any[])=>history.push(args)}})},
    action:{addNotificationListener(){},batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?{bounds:{left:10,top:20,right:138,bottom:148},mode:{_value:'normal'}}:{})},
    imaging:{getPixels:async({layerID,applyAlpha}:any)=>{assert.equal(applyAlpha,false);return {imageData:{width:128,height:128,components:4,getData:async()=>pixels[layerID-7],dispose(){disposed++;}}};},
      createImageDataFromBuffer:async(bytes:Uint8Array)=>{imported.push(Uint8Array.from(bytes));return {dispose(){disposed++;}};},putPixels:async()=>{}}};
  const dom=new JSDOM(await readFile(join(photoshopDir,'index.html'),'utf8'),{runScripts:'outside-only'}),w=dom.window as any;
  try{
    w.require=(name:string)=>name==='photoshop'?ps:{entrypoints:{setup(){}}};
    const write=async(value:string)=>{writing=true;await writeGate;clipboard.push(value);};
    Object.defineProperty(w.navigator,'clipboard',{value:clipboardAPI==='modern'?{writeText:write,readText:async()=>clipboard[0]}:{setContent:async(data:any)=>write(data['text/plain']),getContent:async()=>({'text/plain':clipboard[0]})}});
    w.eval(await readFile(join(photoshopDir,'main.js'),'utf8'));
    w.document.getElementById('copy').click();await until(()=>writing);
    assert.equal(w.document.getElementById('copy').disabled,true);assert.equal(w.document.getElementById('paste').disabled,true);
    w.document.getElementById('copy').focus();const keyboardCopy=new w.Event('copy',{cancelable:true});
    Object.defineProperty(keyboardCopy,'clipboardData',{value:{setData(){throw new Error('copy must wait for the pending clipboard write');}}});
    w.document.dispatchEvent(keyboardCopy);assert.equal(w.document.getElementById('paste').disabled,true);
    doc.activeLayers=[source[0]];releaseWrite();await until(()=>clipboard.length===1);
    await until(()=>w.document.getElementById('selection-count').textContent==='1 项');
    assert.ok(clipboard[0].startsWith('RELAY/2:'));
    const p=decodePackage(clipboard[0]);assert.equal(p.nodes.length,2);assert.equal(p.source,'photoshop');assert.equal(p.nodes[0].name,'透明图层 B');assert.equal(p.nodes[0].opacity,.5);
    w.document.getElementById('paste').click();await until(()=>w.document.getElementById('receipt-title').textContent==='已粘贴');
    assert.deepEqual(imported,[pixels[1],pixels[0]]);assert.equal(disposed,4);assert.deepEqual(history,[[1,true]]);
  }finally{dom.window.close();}
});

test('packaged jsDesign upload contains exactly five files and the minified plugin starts',async()=>{
  await run(process.execPath,['scripts/notices.mjs'],{cwd:root});
  const output=await mkdtemp(join(tmpdir(),'ps-bridge-package-test-'));
  try{
    await run(process.execPath,['scripts/package.mjs'],{cwd:root,env:{...process.env,PS_BRIDGE_PACKAGE_DIR:output,PS_BRIDGE_PUBLIC_DOWNLOAD:'1',PS_BRIDGE_DOWNLOAD_URL:'https://example.org/Ps-Bridge.ccx'}});
    const {version}=JSON.parse(await readFile(root+'package.json','utf8'));
    const archive=unzipSync(await readFile(join(output,`Ps Bridge-jsDesign-${version}.zip`)));
    assert.deepEqual(Object.keys(archive).sort(),['code.js','cover.png','icon.png','manifest.json','ui.html']);
    for(const name of ['icon.png','cover.png'])assert.deepEqual(Buffer.from(archive[name]),await readFile(root+name));
    const manifest=JSON.parse(Buffer.from(archive['manifest.json']).toString('utf8'));
    assert.equal(manifest.main,'code.js');
    assert.equal(manifest.ui,'ui.html');
    const psBytes=await readFile(join(output,`Ps Bridge-Photoshop-${version}.ccx`));
    const ps=unzipSync(psBytes);
    const ui=new JSDOM(Buffer.from(archive['ui.html']).toString('utf8'),{runScripts:'outside-only'});
    const win=ui.window;
    const download=win.document.querySelector<HTMLAnchorElement>('#ps-download')!;
    assert.equal(download.download,'Ps-Bridge.ccx');
    assert.equal(download.target,'');
    assert.equal(download.href,'data:application/octet-stream;base64,'+psBytes.toString('base64'));
    let copiedUrl='';
    Object.defineProperty(win.navigator,'clipboard',{value:{writeText:async(value:string)=>{copiedUrl=value;}}});
    win.eval(win.document.querySelector('script')!.textContent!);
    download.addEventListener('click',event=>event.preventDefault());
    download.click();
    assert.equal(win.document.getElementById('ps-guide')!.hidden,false);
    win.document.getElementById('ps-copy-url')!.click();
    assert.equal(copiedUrl,'https://example.org/Ps-Bridge.ccx');
    win.close();
    assert.deepEqual(Object.keys(ps).sort(),['LICENSE','THIRD_PARTY_NOTICES.md','index.html','main.js','manifest.json','panel.png','panel@2x.png','plugin.png','plugin@2x.png']);
    assert.equal(JSON.parse(Buffer.from(ps['manifest.json']).toString()).version,version);
    assert.ok(!Buffer.from(ps['index.html']).toString().includes('example.org'));
    const code=Buffer.from(archive['code.js']).toString('utf8');
    assert.doesNotThrow(()=>parse(code,{ecmaVersion:2015,sourceType:'script'}));
    const license=await readFile(join(root,'LICENSE'),'utf8');
    assert.ok(code.includes(license));
    assert.equal(Buffer.from(ps['LICENSE']).toString(),license);
    assert.ok(code.replace(download.href,'').length<(await readFile(root+'dist/jsdesign/code.js','utf8')).length);
    let shown=false;
    const jsDesign:any={currentPage:{selection:[]},ui:{postMessage(){}},on(){},
      showUI(html:string){assert.ok(html.includes(version));shown=true;}};
    vm.runInNewContext(code,{jsDesign,btoa,atob},{timeout:5000,contextCodeGeneration:{strings:false,wasm:false}});
    assert.equal(shown,true);
  }finally{await rm(output,{recursive:true,force:true});}
});

test('a Photoshop menu copy locks the panel synchronously and cannot start a second action',async()=>{
  let config:any;const written:string[]=[];
  const layer={id:7,name:'shape',opacity:100,visible:true},doc={id:1,mode:'RGB',bitsPerChannel:8,width:100,height:100,title:'doc',layers:[layer],activeLayers:[layer]};
  const descriptor={boundsNoEffects:{left:0,top:0,right:100,bottom:100},hasVectorMask:true,adjustment:[{color:{red:10,green:20,blue:30}}],pathContents:{pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{points:[[0,0],[100,0],[100,100]].map(([x,y])=>({anchor:{horizontal:x,vertical:y}}))}]}]}};
  const ps:any={app:{documents:[doc],activeDocument:doc,fonts:[]},core:{executeAsModal:async(fn:any)=>{await new Promise(resolve=>setTimeout(resolve,20));return fn({});}},action:{addNotificationListener(){},batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?descriptor:{})},constants:{}};
  const dom=new JSDOM(await readFile(join(photoshopDir,'index.html'),'utf8'),{runScripts:'outside-only'}),w=dom.window as any;
  try{
    w.require=(name:string)=>name==='photoshop'?ps:{entrypoints:{setup:(value:any)=>config=value}};
    Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async(value:string)=>{written.push(value);}}});
    w.eval(await readFile(join(photoshopDir,'main.js'),'utf8'));
    const get=(id:string)=>w.document.getElementById(id);
    await until(()=>!get('copy').disabled);
    const pending=config.commands.copySelection();
    assert.equal(get('copy').disabled,true);
    assert.equal(get('paste').disabled,true);
    get('copy').click();
    get('paste').click();
    assert.equal(get('receipt-title').textContent,'读取中');
    assert.equal(written.length,0);
    await pending;await until(()=>written.length===1&&get('receipt-title').textContent==='已复制');
    assert.equal(decodePackage(written[0]).nodes[0].type,'vector');
    assert.equal(get('copy').disabled,false);assert.equal(get('paste').disabled,false);
    get('operation-diagnose').click();await until(()=>written.length===2&&get('diagnostic-status').textContent.includes('操作诊断'));
    const report=JSON.parse(written[1]);
    assert.equal(report.outcome,'success');assert.ok(report.phases.host.stages.some((s:any)=>s.stage==='host:copy-start'));
    assert.equal(report.phases.host.stages.filter((s:any)=>s.stage==='host:copy-start').length,1);
  }finally{w.close();}
});

async function photoshopClippingPanel(){
  let config:any,modalDepth=0,duplicates=0,closeDialog:(value:string)=>void=()=>{};
  const writes:string[]=[],alerts:string[]=[];
  const clipped={id:7,name:'选中的剪贴图层',kind:'pixel',opacity:100,visible:true,isClippingMask:true};
  const base={id:8,name:'未选中的文字底图',kind:'text',opacity:100,visible:true};
  const bounds={left:0,top:0,right:2,bottom:2};
  const layers=[clipped,base];
  const doc={id:1,mode:'RGB',bitsPerChannel:8,width:2,height:2,title:'测试文档',layers,activeLayers:layers.slice(0,1),
    async duplicate(){
      duplicates++;
      const copy={id:2,width:2,height:2,layers:doc.layers.map(layer=>({...layer,id:layer.id+100})),
        async closeWithoutSaving(){app.activeDocument=doc;app.documents=[doc];}};
      app.activeDocument=copy;app.documents.push(copy);
      return copy;
    },
  };
  const app:{documents:any[];activeDocument:any}={documents:[doc],activeDocument:doc};
  const ps={
    app,constants:{LayerKind:{NORMAL:'pixel'}},
    core:{
      async executeAsModal(fn:any){modalDepth++;try{return await fn({});}finally{modalDepth--;}},
      async showAlert({message}:{message:string}){alerts.push(message);},
    },
    action:{addNotificationListener(){},batchPlay:async(ds:any[])=>ds.map(d=>{
      const id=d._target?.find((target:any)=>target._ref==='layer')?._id;
      return d._obj==='get'?{bounds,boundsNoEffects:bounds,group:id%100===7,...(id%100===8?{textKey:{textKey:'文字'}}:{})}:{};
    })},
    imaging:{async getPixels({documentID}:any){
      assert.equal(documentID,2);
      return {sourceBounds:bounds,imageData:{width:2,height:2,components:4,componentSize:8,
        async getData(){return new Uint8Array(16).fill(255);},dispose(){}}};
    }},
  };
  const dom=new JSDOM(await readFile(join(photoshopDir,'index.html'),'utf8'),{runScripts:'outside-only'}),w=dom.window as any;
  w.require=(name:string)=>name==='photoshop'?ps:{entrypoints:{setup:(value:any)=>config=value}};
  Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async(value:string)=>{writes.push(value);}}});
  w.eval(await readFile(join(photoshopDir,'main.js'),'utf8'));
  return {w,config,doc,app,base,clipped,writes,alerts,get:(id:string)=>w.document.getElementById(id),
    duplicates:()=>duplicates,modalDepth:()=>modalDepth,
    useNativeDialog(){
      w.HTMLDialogElement.prototype.showModal=function(){
        assert.equal(modalDepth,0);
        this.setAttribute('open','');
        return new Promise<string>(resolve=>{closeDialog=resolve;});
      };
      w.HTMLDialogElement.prototype.close=function(value:string){this.removeAttribute('open');closeDialog(value);};
    },
  };
}

test('Photoshop panel confirms the affected scope once and refuses stale or cancelled copies',async()=>{
  const ui=await photoshopClippingPanel(),{w,config,doc,app,base,get,writes}=ui;
  const title=()=>get('receipt-title').textContent;
  try{
    config.panels.relayPanel.show();
    get('copy').click();
    await until(()=>title()==='等待确认');
    assert.equal(ui.modalDepth(),0);
    assert.match(get('copy-confirmation-items').textContent,/未选中的文字底图/);
    assert.equal(ui.duplicates(),0);assert.equal(writes.length,0);
    get('copy-cancel').click();
    await until(()=>title()==='已取消');
    get('copy-confirm').click();
    assert.equal(get('copy-confirmation').style.display,'none');
    assert.equal(ui.duplicates(),0);assert.equal(writes.length,0);

    get('copy').click();
    await until(()=>title()==='等待确认');
    doc.activeLayers=[base];
    get('copy-confirm').click();
    await until(()=>['需要处理','操作未完成'].includes(title()));
    assert.match(get('status').textContent,/重新|变化|变更|改变/);
    assert.equal(ui.duplicates(),0);assert.equal(writes.length,0);

    get('copy').click();
    await until(()=>title()==='等待确认');
    assert.match(get('copy-confirmation-items').textContent,/未选.*选中的剪贴图层/);
    assert.match(get('copy-confirmation-items').textContent,/编辑/);
    get('copy-confirm').click();
    get('copy-confirm').click();
    await until(()=>title()==='已复制');
    assert.equal(ui.duplicates(),1);assert.equal(writes.length,1);
    assert.equal(decodePackage(writes[0]).nodes[0].type,'image');
    assert.deepEqual(app.documents,[doc]);
  }finally{w.close();}
});

test('Photoshop menu confirms through a native dialog and rejects a second copy while it waits',async()=>{
  const ui=await photoshopClippingPanel(),{w,config,get,writes}=ui;
  try{
    ui.useNativeDialog();
    const first=config.commands.copySelection();
    await until(()=>!!w.document.querySelector('dialog[open]'));
    assert.match(w.document.querySelector('dialog').textContent,/未选中的文字底图/);
    await config.commands.copySelection();
    assert.equal(writes.length,0);assert.equal(ui.duplicates(),0);
    w.document.querySelector('dialog').close('reasonCanceled');
    await first;
    assert.equal(get('receipt-title').textContent,'已取消');
    assert.equal(w.document.querySelector('dialog'),null);
    assert.equal(writes.length,0);assert.equal(ui.duplicates(),0);

    config.panels.relayPanel.show();
    const second=config.commands.copySelection();
    await until(()=>!!w.document.querySelector('dialog[open]'));
    get('copy-confirm').click();
    await second;
    assert.equal(w.document.querySelector('dialog'),null);
    assert.equal(writes.length,1);assert.equal(ui.duplicates(),1);
    assert.equal(decodePackage(writes[0]).nodes[0].type,'image');
  }finally{w.close();}
});

test('Photoshop menu directs the user to the panel when its confirmation dialog cannot open',async()=>{
  const ui=await photoshopClippingPanel(),{w,config,get,writes,alerts}=ui;
  try{
    w.HTMLDialogElement.prototype.showModal=()=>Promise.reject(new Error('dialog unavailable'));
    await config.commands.copySelection();
    assert.match(alerts[0],/打开 Ps Bridge 面板/);
    assert.equal(get('receipt-title').textContent,'操作未完成');
    assert.equal(get('copy-confirmation').style.display,'none');
    assert.equal(writes.length,0);assert.equal(ui.duplicates(),0);
    config.panels.relayPanel.show();
    get('copy').click();
    await until(()=>get('receipt-title').textContent==='等待确认');
    get('copy-cancel').click();
    await until(()=>get('receipt-title').textContent==='已取消');
    assert.equal(writes.length,0);assert.equal(ui.duplicates(),0);
  }finally{w.close();}
});
test('Photoshop menu copy uses the global style policy without a panel toggle',async()=>{
  let config:any;const written:string[]=[];
  const layer={id:7,name:'gradient',opacity:100,visible:true},doc={id:1,mode:'RGB',bitsPerChannel:8,width:100,height:100,layers:[layer],activeLayers:[layer]};
  const gradient={type:{_value:'linear'},align:true,gradient:{gradientForm:{_value:'customStops'},colors:[{location:0,color:{red:0,green:0,blue:0}},{location:4096,color:{red:255,green:255,blue:255}}],transparency:[{location:0,opacity:{_value:100}},{location:4096,opacity:{_value:100}}]}};
  const descriptor={boundsNoEffects:{left:0,top:0,right:100,bottom:100},hasVectorMask:true,adjustment:[gradient],pathContents:{pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{points:[[0,0],[100,0],[100,100]].map(([x,y])=>({anchor:{horizontal:x,vertical:y}}))}]}]}};
  const ps:any={app:{documents:[doc],activeDocument:doc},core:{executeAsModal:async(fn:any)=>fn({})},action:{addNotificationListener(){},batchPlay:async(ds:any[])=>ds.map(d=>d._obj==='get'?descriptor:{})},constants:{}};
  const dom=new JSDOM(await readFile(join(photoshopDir,'index.html'),'utf8'),{runScripts:'outside-only'}),w=dom.window as any;
  try{
    w.require=(name:string)=>name==='photoshop'?ps:{entrypoints:{setup:(value:any)=>config=value}};Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async(value:string)=>written.push(value)}});
    w.eval(await readFile(join(photoshopDir,'main.js'),'utf8'));assert.equal(w.document.getElementById('experimental-styles'),null);
    await config.commands.copySelection();assert.equal(written.length,1);assert.equal(decodePackage(written[0]).nodes[0].fills[0].type,'gradient');
    w.document.getElementById('operation-diagnose').click();await until(()=>written.length===2);
    const report=JSON.parse(written[1]);
    assert.equal(report.kind,'operation');assert.equal(report.outcome,'success');assert.equal(report.privacy,'no-design-content');
    assert.ok(report.phases.host.stages.some((s:any)=>s.stage==='host:copy-start'));assert.ok(report.phases.host.stages.some((s:any)=>s.stage==='host:encode'));
    assert.ok(!written[1].includes('gradient')&&!written[1].includes('Ps Bridge · 读取选中图层'));
    await config.commands.copySelection();assert.equal(written.length,3);assert.equal(w.document.getElementById('receipt-title').textContent,'已复制');assert.equal(decodePackage(written[2]).nodes[0].fills[0].type,'gradient');
  }finally{w.close();}
});

test('shipped jsDesign paste button reports a partial paste and still replaces the original on a later full return',async()=>{
  const page:any={id:'page',children:[],selection:[]};
  function attach(parent:any,child:any,index=parent.children.length){
    if(child.parent)child.parent.children=child.parent.children.filter((old:any)=>old!==child);
    parent.children.splice(index,0,child);child.parent=parent;
  }
  const make=(type:string)=>{
    const data=new Map<string,string>();
    const result:any={type,children:[],removed:false,relativeTransform:[[1,0,0],[0,1,0]],
      resize(width:number,height:number){this.width=width;this.height=height;},
      appendChild(child:any){attach(this,child);},
      getPluginData(key:string){return data.get(key)||'';},setPluginData(key:string,value:string){data.set(key,value);},
      remove(){this.removed=true;this.parent.children=this.parent.children.filter((old:any)=>old!==this);},
    };return result;
  };
  page.appendChild=(child:any)=>attach(page,child);
  page.insertChild=(idx:number,child:any)=>attach(page,child,idx);
  const original=make('FRAME');original.name='海报';original.setPluginData('psBridgeId','jsd:testScope57');page.appendChild(original);
  original.appendChild(make('VECTOR'));original.appendChild(make('VECTOR'));
  const price=node({id:'price',name:'价格'});
  const partial=pkg([price]);partial.source='photoshop';
  partial.sourceCanvases=[{id:'original',bridgeId:'jsd:testScope57',name:'海报',width:96,height:96,left:0,top:0,nodeIds:['price']}];
  const full=pkg([node({id:'full',type:'frame',paths:undefined,bridgeId:'jsd:testScope57',
    sourceProvenance:{scope:'whole-artboard',completeness:'complete'},children:[price,node({id:'picture'})]})]);full.source='photoshop';
  let clipboard=encodePackage(partial),html='',w:any;
  const events=new Map<string,()=>void>(),completions:any[]=[];
  const host={currentPage:page,on:(id:string,cb:()=>void)=>events.set(id,cb),showUI:(s:string)=>{html=s;},
    createFrame:()=>make('FRAME'),createVector:()=>make('VECTOR'),viewport:{scrollAndZoomIntoView(){}},commitUndo(){},
    ui:{onmessage:undefined as any,postMessage(m:any){
      if(m.type==='complete')completions.push(m);
      if(w)w.dispatchEvent(new w.MessageEvent('message',{source:null,data:{pluginMessage:m}}));
    }}};
  vm.runInNewContext(await readJsDesign('code.js'),{jsDesign:host,setTimeout,clearTimeout},{timeout:5000});
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://js.design/test'});w=dom.window;
  try{
    w.postMessage=(e:any)=>void host.ui.onmessage(e.pluginMessage);
    Object.defineProperty(w.navigator,'clipboard',{value:{readText:async()=>clipboard}});
    for(const s of w.document.querySelectorAll('script'))w.eval(s.textContent);
    const get=(id:string)=>w.document.getElementById(id);
    get('paste').click();await until(()=>completions.length===1);
    assert.equal(get('receipt-title').textContent,'已粘贴');
    assert.match(get('receipt-detail').textContent,/另行粘贴/);
    assert.equal(get('status').textContent,completions[0].issues.find((i:any)=>i.code==='REPLACE_IN_PLACE_SKIPPED').message);
    assert.ok(page.children.includes(original));assert.equal(original.children.length,2);
    const separate=page.children.find((n:any)=>n!==original);assert.equal(separate.children.length,1);
    clipboard=encodePackage(full);get('paste').click();await until(()=>completions.length===2);
    assert.match(get('receipt-detail').textContent,/原地更新 1 画板/);
    assert.equal(original.removed,true);assert.ok(page.children.includes(separate));assert.equal(page.children.length,2);
  }finally{events.get('close')?.();w.close();}
});
