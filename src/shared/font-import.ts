import type { BridgePackage, Issue } from './model';
import { countNodes } from './model';
import type { FontClientMessage, HostMessage } from './messages';
import { FontResolutionRequired, type FontOptions } from './fonts';
import { finishOperation, recordStage, isOperationCancelled } from './diagnostics';

// Only one pending paste is held in host memory. Confirmation carries font IDs,
// never a replacement package from the panel. No document changes precede it.
export function fontImportSession(send:(message:HostMessage)=>unknown,importer:(p:BridgePackage,options:FontOptions)=>Promise<Issue[]>) {
  let serial=0,pending:{id:number;package:BridgePackage;error:FontResolutionRequired;preferences?:Record<string,string>;operationId?:string;autoFallback?:boolean;replaceExisting?:boolean}|undefined;
  const withOperation=(operationId?:string)=>(operationId?{operationId}:{});
  async function run(p:BridgePackage,options:FontOptions={}) {
    pending=undefined;
    const shouldCancel=options.shouldCancel||(()=>isOperationCancelled(options.operationId));
    const effective:FontOptions={...options,shouldCancel};
    try{
      const issues=await importer(p,effective);
      finishOperation('success');
      send({type:'complete',count:countNodes(p.nodes),issues,...withOperation(options.operationId)});
    }
    catch(e){
      if(!(e instanceof FontResolutionRequired))throw e;
      // A cancel requested while the font service was running must not open a
      // stale confirmation panel for an operation the user already cancelled.
      if(shouldCancel()){
        recordStage('host:cancelled-before-create');finishOperation('cancelled');
        send({type:'cancelled',message:'已取消导入，尚未创建图层。',...withOperation(options.operationId)});
        return;
      }
      const id=++serial;pending={id,package:p,error:e,preferences:options.preferences,operationId:options.operationId,autoFallback:options.autoFallback,replaceExisting:options.replaceExisting};
      recordStage('host:fonts-required',{requests:e.prompt.requests.length});
      send({type:'fonts-required',requestId:id,prompt:e.prompt,...withOperation(options.operationId)});
    }
  }
  return {
    get waiting(){return !!pending;},
    get pendingOperationId(){return pending&&pending.operationId;},
    start:(p:BridgePackage,preferences:Record<string,string>={},operationId?:string,autoFallback?:boolean,replaceExisting?:boolean)=>run(p,{preferences,operationId,autoFallback,replaceExisting}),
    reset(){pending=undefined;},
    // A pending font decision created no document content, so cancelling it is
    // immediate. A running import is cancelled by the host loop, not here.
    cancel(operationId?:string){
      if(!pending)return false;
      if(operationId&&pending.operationId&&operationId!==pending.operationId)return false;
      const id=pending.operationId;pending=undefined;
      recordStage('host:cancel-pending-fonts');finishOperation('cancelled');
      send({type:'cancelled',message:'已取消导入，尚未创建图层。',...withOperation(id)});
      return true;
    },
    async handle(message:FontClientMessage){
      const current=pending;
      if(!current||message.requestId!==current.id)throw new Error('字体确认已过期，请重新粘贴。');
      if(message.operationId&&current.operationId&&message.operationId!==current.operationId)throw new Error('字体确认已过期，请重新粘贴。');
      if(message.type==='cancel-fonts'){pending=undefined;recordStage('host:cancel-pending-fonts');finishOperation('cancelled');send({type:'cancelled',message:'已取消导入，尚未创建图层。',...withOperation(current.operationId)});return;}
      if(message.type==='retry-fonts'){await run(current.package,{preferences:current.preferences,operationId:current.operationId,autoFallback:current.autoFallback,replaceExisting:current.replaceExisting});return;}
      if(message.type!=='confirm-fonts')return;
      const choices=message.choices,keys=current.error.prompt.requests.map(r=>r.key);
      if(!choices||typeof choices!=='object'||Array.isArray(choices)||Object.keys(choices).length!==keys.length||keys.some(k=>!Object.prototype.hasOwnProperty.call(choices,k)||typeof choices[k]!=='string'||!current.error.catalog.some(f=>f.id===choices[k])))throw new Error('请为每项缺失字体选择有效的目标字体，再确认导入。');
      await run(current.package,{catalog:current.error.catalog,choices,preferences:current.preferences,operationId:current.operationId,autoFallback:current.autoFallback,replaceExisting:current.replaceExisting});
    }
  };
}
