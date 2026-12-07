import { exportSelection, importPackage, type PsHost, batch } from './adapter';
import { encodePackage, decodePackage, ConversionError, OperationCancelled } from '../shared/protocol';
import { fontImportSession } from '../shared/font-import';
import { layoutDiagnostics, beginOperation, currentOperationId, isOperationCancelled, requestCancel, recordStage, finishOperation, failOperation, operationDiagnosticsWithUi } from '../shared/diagnostics';
import { createProgress } from '../shared/progress';
import { EXPERIMENTAL_STYLES } from '../shared/styles';
import { countNodes, type Issue } from '../shared/model';
import { mountPanel } from '../ui/panel';
import type { ClientMessage, HostMessage } from '../shared/messages';
declare function require(name:string):any;
const ps:PsHost=require('photoshop');
const {entrypoints}=require('uxp');
let busy=false,lastSelectionKey='',runningOperationId:string|undefined;
let pendingRasterization:{operationId:string;resolve:(confirmed:boolean)=>void}|undefined;
const ui=mountPanel('photoshop',handle,{isHostBusy:()=>busy});
const send=(message:HostMessage)=>ui.receive(message);
const withOperation=(operationId?:string)=>(operationId?{operationId}:{});
const fontImport=fontImportSession(send,async(p,options)=>{
  const progress=createProgress(m=>send({type:'progress',message:m,...withOperation(options.operationId)}),100);
  const started=Date.now();
  try{
    const issues=await importPackage(ps,p,progress.report,options);
    console.info('[Ps Bridge timing] PS import',{ms:Date.now()-started,nodes:countNodes(p.nodes)});
    recordStage('host:import',{ms:Date.now()-started,nodes:countNodes(p.nodes)});
    return issues;
  }finally{progress.flush();}
});
function selection(force=true){const d=ps.app.documents.length?ps.app.activeDocument:null,s=d?Array.from(d.activeLayers) as any[]:[],key=JSON.stringify([d?.id,s.map(n=>[n.id,n.name])]);if(!force&&key===lastSelectionKey)return;lastSelectionKey=key;send({type:'selection',count:s.length,name:s.length===1?s[0].name:s.length?`${s.length} 个对象`:'未选择图层',host:'photoshop'});}
function decideRasterization(operationId:string,confirmed:boolean){
  if(pendingRasterization?.operationId!==operationId)return;
  const {resolve}=pendingRasterization;
  pendingRasterization=undefined;
  resolve(confirmed);
}
async function confirmRasterization(issues:Issue[],operationId:string,fromMenu?:true){
  if(isOperationCancelled(operationId))return false;
  recordStage('host:rasterization-required',{issues:issues.length});
  if(fromMenu){
    try{return await ui.confirmRasterizationInDialog(issues);}
    catch{
      const message='这次复制需要确认图片范围。请打开 Ps Bridge 面板，再点击「复制选中内容」。';
      try{await ps.core.showAlert?.({message});}catch{}
      throw new Error(message);
    }
  }
  const decision=new Promise<boolean>(resolve=>{pendingRasterization={operationId,resolve};});
  try{
    await send({type:'rasterization-required',issues,operationId});
    return await decision;
  }finally{decideRasterization(operationId,false);}
}
function reportError(error:unknown,operationId?:string,copying=false){
  if(error instanceof OperationCancelled||(!!operationId&&isOperationCancelled(operationId))){
    recordStage('host:cancelled');finishOperation('cancelled');
    send({type:'cancelled',message:copying?'已取消本次复制。':'已取消本次操作，未完成的图层已清理。',...withOperation(operationId)});
    return;
  }
  failOperation(error);
  if(error instanceof ConversionError)send({type:'blocked',issues:error.issues,message:error.message,...withOperation(operationId)});
  else send({type:'error',message:error instanceof Error?error.message:'操作失败，请重试。',...withOperation(operationId)});
}
async function handle(message:ClientMessage){
  if(message.type==='layout-diagnostics'){send({type:'diagnostics',kind:'layout',text:layoutDiagnostics()});return;}
  if(message.type==='operation-diagnostics'){
    const operationId=currentOperationId();
    send({type:'diagnostics',kind:'operation',text:operationDiagnosticsWithUi(message.uiReport),...withOperation(operationId)});
    return;
  }
  if(message.type==='cancel-operation'){
    requestCancel(message.operationId);
    decideRasterization(message.operationId,false);
    if(fontImport.cancel(message.operationId))recordStage('host:cancel-pending-fonts');
    return;
  }
  if(message.type==='confirm-rasterization'||message.type==='cancel-rasterization'){
    decideRasterization(message.operationId,message.type==='confirm-rasterization');
    return;
  }
  if(message.type==='ready'){selection();return;}
  if(busy){
    // Never drop a panel request silently: the panel would stay locked with no
    // host reply. Complete its operation with an explicit retryable error.
    const operationId=(message as {operationId?:string}).operationId;
    if(operationId&&operationId!==runningOperationId)send({type:'error',message:'宿主正在处理另一项操作，请等待完成后再试。',operationId});
    return;
  }
  busy=true;
  let operationId=currentOperationId();
  try{
    if(message.type==='confirm-fonts'||message.type==='retry-fonts'||message.type==='cancel-fonts'){
      runningOperationId=(message as {operationId?:string}).operationId;
      await fontImport.handle(message);return;
    }
    if(fontImport.waiting)throw new Error('请先确认字体或取消当前导入。');
    if(message.type==='prepare-copy'){
      operationId=beginOperation('photoshop','copy',message.operationId);runningOperationId=operationId;
      recordStage('host:copy-start',{selected:ps.app.documents.length?ps.app.activeDocument.activeLayers.length:0});
      const progress=createProgress(m=>send({type:'progress',message:m,...withOperation(operationId)}),100);
      const copyOperationId=operationId;
      let p;
      try{
        p=await exportSelection(ps,progress.report,EXPERIMENTAL_STYLES,()=>isOperationCancelled(copyOperationId),issues=>{
          progress.flush();
          return confirmRasterization(issues,copyOperationId,message.fromMenu);
        },message.autoFallback!==false);
      }finally{progress.flush();}
      if(isOperationCancelled(copyOperationId))throw new OperationCancelled();
      recordStage('host:export',{nodes:countNodes(p.nodes),assets:Object.keys(p.assets).length});
      if(p.issues.some(i=>i.severity==='error'))throw new ConversionError(p.issues);
      const started=Date.now(),text=encodePackage(p);
      console.info('[Ps Bridge timing] PS encode',{ms:Date.now()-started,characters:text.length,nodes:countNodes(p.nodes)});
      recordStage('host:encode',{ms:Date.now()-started,characters:text.length,nodes:countNodes(p.nodes)});
      finishOperation('success');
      await send({type:'prepared',text,count:countNodes(p.nodes),issues:p.issues,...withOperation(operationId)});
    }else if(message.type==='paste'){
      operationId=beginOperation('photoshop','paste',message.operationId);runningOperationId=operationId;
      recordStage('host:paste-start',{characters:message.text.length});
      const started=Date.now(),p=decodePackage(message.text);
      console.info('[Ps Bridge timing] PS decode',{ms:Date.now()-started,characters:message.text.length,nodes:countNodes(p.nodes)});
      recordStage('host:decode',{ms:Date.now()-started,characters:message.text.length,nodes:countNodes(p.nodes),assets:Object.keys(p.assets).length});
      await fontImport.start(p,message.fontPreferences,operationId,message.autoFallback!==false);
    }else if(message.type==='select-node')await ps.core.executeAsModal(()=>batch(ps,[{_obj:'select',_target:[{_ref:'layer',_id:Number(message.id)}],makeVisible:false}]),{commandName:'Ps Bridge · 定位图层'});
  }catch(error){fontImport.reset();reportError(error,operationId,message.type==='prepare-copy');}finally{busy=false;runningOperationId=undefined;try{selection(false);}catch{}}
}
entrypoints.setup({panels:{relayPanel:{
  show:()=>selection(),
  hide(){if(pendingRasterization)decideRasterization(pendingRasterization.operationId,false);},
}},commands:{
  copySelection:ui.copySelection,
  pasteBridgeContent:ui.pasteFromClipboard,
}});
ps.action.addNotificationListener(['select','set','make','delete','transform','open','close'],()=>{if(!busy)selection();});
selection();
