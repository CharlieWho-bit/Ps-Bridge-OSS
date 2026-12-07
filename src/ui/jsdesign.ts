import { mountPanel } from './panel';
import { readHostMessage } from '../shared/messages';
import { decodePackage, encodePackage, ConversionError } from '../shared/protocol';
import { countNodes } from '../shared/model';
import { operationDiagnostics, currentOperationId, recordStage } from '../shared/diagnostics';
import type { ClientMessage, HostMessage } from '../shared/messages';
declare const __PS_BRIDGE_VERSION__:string;
const pluginId=document.documentElement.getAttribute('data-ps-bridge-plugin-id')||'relay-design-bridge-jsdesign';
const channel=document.documentElement.getAttribute('data-ps-bridge-channel');
const post=(message:ClientMessage)=>parent.postMessage({pluginId,pluginMessage:message},'*');
const yieldToUI=()=>new Promise<void>(resolve=>window.setTimeout(resolve,0));
const withOperation=(operationId?:string)=>(operationId?{operationId}:{});
const failed=(e:unknown,operationId?:string)=>panel.receive(e instanceof ConversionError?{type:'blocked',issues:e.issues,message:e.message,...withOperation(operationId)}:{type:'error',message:e instanceof Error?e.message:'图层数据处理失败，请重试。',...withOperation(operationId)});
const panel=mountPanel('jsdesign',async message=>{
  // The report merges the UI sandbox phase (decode/encode/clipboard) with the
  // host phase under the same operation id.
  if(message.type==='operation-diagnostics'){post({...message,uiReport:operationDiagnostics()});return;}
  if(message.type!=='paste'){post(message);return;}
  await panel.receive({type:'progress',message:'正在解码剪贴板图层数据…',...withOperation(message.operationId)});
  await yieldToUI();
  try {
    const started=Date.now(),p=decodePackage(message.text);
    console.info('[Ps Bridge timing] UI decode',{ms:Date.now()-started,characters:message.text.length,nodes:countNodes(p.nodes)});
    recordStage('ui:decode',{ms:Date.now()-started,characters:message.text.length,nodes:countNodes(p.nodes),assets:Object.keys(p.assets).length});
    post({type:'paste-package',package:p,newArtboard:message.newArtboard,autoFallback:message.autoFallback,replaceExisting:message.replaceExisting,fontPreferences:message.fontPreferences,operationId:message.operationId});
  }catch(e){await failed(e,message.operationId);}
});
async function receive(message:HostMessage){
  if(message.type!=='copy-package'){await panel.receive(message);return;}
  await panel.receive({type:'progress',message:'正在打包剪贴板数据…'});
  await yieldToUI();
  try {
    const started=Date.now(),p=message.package,text=encodePackage(p);
    console.info('[Ps Bridge timing] UI encode',{ms:Date.now()-started,characters:text.length,nodes:countNodes(p.nodes)});
    recordStage('ui:encode',{ms:Date.now()-started,characters:text.length,nodes:countNodes(p.nodes),assets:Object.keys(p.assets).length});
    await panel.receive({type:'prepared',text,count:countNodes(p.nodes),issues:p.issues,operationId:message.operationId||currentOperationId()});
  }catch(e){await failed(e,message.operationId||currentOperationId());}
}
let answered=false,connectionFailed=false,timer:number|undefined,attempt=0;
document.getElementById('selection-name')!.textContent='连接中…';
window.addEventListener('message',event=>{
  // The native relay can deliver a reply with or without a Window source.
  // Match the active panel's channel without inspecting the sender's window.
  if(!channel||event.data?.pluginMessage?.channel!==channel)return;
  if(event.data?.pluginId&&event.data.pluginId!==pluginId)return;
  const message=readHostMessage(event.data);
  if(!message)return;
  if(message.type==='error'&&!answered){
    connectionFailed=true;
    document.getElementById('selection-name')!.textContent='连接失败';
    document.getElementById('selection-count')!.textContent='';
  }
  if(message.type==='selection'&&connectionFailed){connectionFailed=false;panel.connectionReady();}
  if(message.type==='selection'||message.type==='error'){answered=true;if(timer!==undefined){window.clearTimeout(timer);timer=undefined;}}
  void receive(message);
});
function ready(){
  panel.ready();
  if(!answered){
    if(++attempt<4)timer=window.setTimeout(ready,attempt*350);
    else {
      connectionFailed=true;
      document.getElementById('selection-name')!.textContent='尚未连接到即时设计';
      document.getElementById('selection-count')!.textContent='';
      panel.receive({type:'error',message:`${__PS_BRIDGE_VERSION__} · 未收到宿主响应，请点击复制重试或重新加载插件。`});
    }
  }
}
window.addEventListener('focus',()=>panel.ready());
ready();
