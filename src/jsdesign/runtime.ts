import { exportSelection, importPackage } from './adapter';
import { ConversionError, OperationCancelled } from '../shared/protocol';
import { fontImportSession } from '../shared/font-import';
import { prepareArtboards } from './artboards';
import { layoutDiagnostics, beginOperation, currentOperationId, isOperationCancelled, requestCancel, recordStage, finishOperation, failOperation, operationDiagnosticsWithUi } from '../shared/diagnostics';
import { createProgress } from '../shared/progress';
import { EXPERIMENTAL_STYLES } from '../shared/styles';
import { countNodes } from '../shared/model';
import type { ClientMessage, HostMessage } from '../shared/messages';
declare const jsDesign:any;
declare const channel:string;
const send=(message:HostMessage)=>jsDesign.ui.postMessage({...message,channel});
const withOperation=(operationId?:string)=>(operationId?{operationId}:{});
const fontImport=fontImportSession(send,async(p,options)=>{
  const progress=createProgress(m=>send({type:'progress',message:m,...withOperation(options.operationId)}),100);
  const started=Date.now();
  try{
    const issues=await importPackage(jsDesign,p,progress.report,options);
    console.info('[Ps Bridge timing] jsDesign import',{ms:Date.now()-started,nodes:countNodes(p.nodes)});
    recordStage('host:import',{ms:Date.now()-started,nodes:countNodes(p.nodes)});
    return issues;
  }finally{progress.flush();}
});
let busy=false,runningOperationId:string|undefined,revision=0,lastSelectionKey:string|undefined,lastSelectionIdentity:string|undefined,closed=false,pollTimer:ReturnType<typeof setTimeout>|undefined;
const selection=(force=true)=>{
  const page=jsDesign.currentPage,s=page.selection;
  // Hosts can emit selectionchange for redraws and our temporary image clones.
  // Only actual membership/page changes invalidate a copy; names and order do not.
  const identity=JSON.stringify([page.id,s.map((n:any)=>String(n.id)).sort()]);
  if(identity!==lastSelectionIdentity){lastSelectionIdentity=identity;revision++;}
  const key=JSON.stringify([page.id,s.map((n:any)=>[n.id,n.name])]);
  if(key!==lastSelectionKey)lastSelectionKey=key;else if(!force)return;
  send({type:'selection',count:s.length,name:s.length===1?s[0].name:s.length?`${s.length} 个对象`:'未选择图层',host:'jsdesign'});
};
const error=(e:unknown,operationId?:string)=>{
  // A host step that cannot be interrupted may fail or time out after the user
  // asked to cancel. Its cleanup has already run, so report the user's outcome.
  if(e instanceof OperationCancelled||(!!operationId&&isOperationCancelled(operationId))){
    recordStage('host:cancelled');finishOperation('cancelled');
    send({type:'cancelled',message:'已取消本次操作，未完成的图层已清理。',...withOperation(operationId)});
    return;
  }
  failOperation(e);
  if(e instanceof ConversionError)send({type:'blocked',issues:e.issues,message:e.message,...withOperation(operationId)});
  else send({type:'error',message:e instanceof Error?e.message:'操作失败，请重试。',...withOperation(operationId)});
};
jsDesign.ui.onmessage=async(message:ClientMessage)=>{
  if(message.type==='ready'){try{selection();}catch(e){error(e);}return;}
  if(message.type==='layout-diagnostics'){send({type:'diagnostics',kind:'layout',text:layoutDiagnostics()});return;}
  if(message.type==='operation-diagnostics'){
    const operationId=currentOperationId();
    send({type:'diagnostics',kind:'operation',text:operationDiagnosticsWithUi(message.uiReport),...withOperation(operationId)});
    return;
  }
  // Cancellation must be accepted while busy; the host loop is idle at its
  // awaits, and the token is checked between host steps before more nodes exist.
  if(message.type==='cancel-operation'){
    requestCancel(message.operationId);
    if(fontImport.cancel(message.operationId))recordStage('host:cancel-pending-fonts');
    return;
  }
  if(busy){
    const operationId=(message as {operationId?:string}).operationId;
    if(operationId&&operationId!==runningOperationId)send({type:'error',message:'宿主正在处理另一项操作，请等待完成后再试。',operationId});
    return;
  }
  busy=true;
  let operationId=currentOperationId();
  try{
    if(message.type==='confirm-fonts'||message.type==='retry-fonts'||message.type==='cancel-fonts'){
      // A rejected font decision must not leave a stale pending session that
      // blocks future pastes with no visible prompt.
      runningOperationId=(message as {operationId?:string}).operationId;
      try{await fontImport.handle(message);}catch(e){fontImport.reset();error(e,operationId);}
      return;
    }
    if(message.type==='select-node'){
      const n=jsDesign.getNodeById(message.id);if(n&&!n.removed){jsDesign.currentPage.selection=[n];jsDesign.viewport.scrollAndZoomIntoView([n]);}
      return;
    }
    if(fontImport.waiting){fontImport.reset();throw new Error('请先确认字体或取消当前导入。');}
    if(message.type==='prepare-copy'){
      operationId=beginOperation('jsdesign','copy',message.operationId);runningOperationId=operationId;
      selection(); // Never rely on the panel's cached selection to start a copy.
      recordStage('host:copy-start',{selected:jsDesign.currentPage.selection.length});
      const before=revision,started=Date.now();
      const progress=createProgress(m=>send({type:'progress',message:m,...withOperation(operationId)}),100);
      const p=await (async()=>{try{return await exportSelection(jsDesign,progress.report,EXPERIMENTAL_STYLES,()=>isOperationCancelled(operationId),message.autoFallback!==false);}finally{progress.flush();}})();
      console.info('[Ps Bridge timing] jsDesign export',{ms:Date.now()-started,nodes:countNodes(p.nodes)});
      recordStage('host:export',{ms:Date.now()-started,nodes:countNodes(p.nodes),assets:Object.keys(p.assets).length});
      selection(false); // Detect selection changes even when the host event was missed.
      if(before!==revision)throw new Error('读取期间选中内容发生变化，请重新复制。');
      if(p.issues.some(i=>i.severity==='error'))throw new ConversionError(p.issues);
      recordStage('host:copy-ready',{nodes:countNodes(p.nodes)});
      finishOperation('success');
      send({type:'copy-package',package:p,...withOperation(operationId)});
    }else if(message.type==='paste-package'){
      operationId=beginOperation('jsdesign','paste',message.operationId);runningOperationId=operationId;
      recordStage('host:paste-start',{nodes:countNodes(message.package.nodes)});
      send({type:'progress',message:'正在校验并创建可编辑图层…',...withOperation(operationId)});
      const prepared=prepareArtboards(message.package,message.newArtboard!==false);
      recordStage('host:artboards',{roots:prepared.nodes.length,nodes:countNodes(prepared.nodes)});
      await fontImport.start(prepared,message.fontPreferences,operationId,message.autoFallback!==false,message.replaceExisting===true);
    }
  }catch(e){if(!fontImport.waiting)fontImport.reset();error(e,operationId);}finally{busy=false;runningOperationId=undefined;}
};
function listen(type:string,callback:()=>void){
  try{jsDesign.on(type,callback);}catch(e){if(typeof console!=='undefined')console.warn(`Ps Bridge: ${type} 监听不可用，使用选区轮询。`,e);}
}
listen('selectionchange',()=>{try{selection(false);}catch(e){error(e);}});
listen('currentpagechange',()=>{try{selection(false);}catch(e){error(e);}});
listen('documentchange',()=>{if(!busy)try{selection(false);}catch(e){error(e);}});
listen('close',()=>{closed=true;if(pollTimer!==undefined)clearTimeout(pollTimer);});
function poll(){
  if(closed)return;
  try{selection(false);}catch{} // Page transitions can briefly invalidate the current page.
  if(typeof setTimeout==='function')pollTimer=setTimeout(poll,800);
}
try{selection();}catch(e){error(e);}
if(typeof setTimeout==='function')pollTimer=setTimeout(poll,800);
