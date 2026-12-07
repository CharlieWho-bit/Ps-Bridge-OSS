import type { Issue, BridgePackage } from './model';
import type { FontPrompt } from './fonts';
export type FontClientMessage=(|{type:'confirm-fonts';requestId:number;choices:Record<string,string>;operationId?:string}
  |{type:'retry-fonts'|'cancel-fonts';requestId:number;operationId?:string});
export type ClientMessage =
  |{type:'prepare-copy';operationId?:string;fromMenu?:true;autoFallback?:boolean}
  |{type:'confirm-rasterization'|'cancel-rasterization';operationId:string}
  |{type:'paste';text:string;newArtboard?:boolean;autoFallback?:boolean;replaceExisting?:boolean;fontPreferences?:Record<string,string>;operationId?:string}
  |{type:'paste-package';package:BridgePackage;newArtboard?:boolean;autoFallback?:boolean;replaceExisting?:boolean;fontPreferences?:Record<string,string>;operationId?:string}
  |{type:'select-node';id:string}
  |{type:'cancel-operation';operationId:string}
  |{type:'operation-diagnostics';uiReport?:string}
  |{type:'ready'|'layout-diagnostics'}
  |FontClientMessage;
export type HostMessage =
  |{type:'selection';count:number;name:string;host:'jsdesign'|'photoshop';operationId?:string}
  |{type:'progress';message:string;operationId?:string}
  |{type:'prepared';text:string;count:number;issues:Issue[];operationId?:string}
  |{type:'rasterization-required';issues:Issue[];operationId:string}
  |{type:'copy-package';package:BridgePackage;operationId?:string}
  |{type:'fonts-required';requestId:number;prompt:FontPrompt;operationId?:string}
  |{type:'cancelled';message:string;operationId?:string}
  |{type:'diagnostics';text:string;kind?:'layout'|'operation';operationId?:string}
  |{type:'blocked';issues:Issue[];message:string;operationId?:string}
  |{type:'complete';count:number;issues:Issue[];operationId?:string}
  |{type:'error';message:string;operationId?:string};

export const isPsBridgeText=(text:string)=>text.startsWith('RELAY/1:')||text.startsWith('RELAY/2:');

// The native bridge supplies plain objects, sometimes without a Window source.
// Validate the envelope before dispatching it to clipboard or DOM handlers.
export function readHostMessage(data:unknown):HostMessage|undefined {
  const m=(data as {pluginMessage?:any}|null)?.pluginMessage;
  if(!m||typeof m!=='object')return;
  const text=(value:unknown)=>typeof value==='string';
  const count=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=0;
  const op=(value:unknown)=>value===undefined||typeof value==='string';
  const issues=(value:unknown)=>Array.isArray(value)&&value.every(i=>i&&['error','warning'].includes(i.severity)&&[i.code,i.nodeId,i.nodeName,i.message].every(text));
  if(m.type==='selection'&&count(m.count)&&text(m.name)&&['jsdesign','photoshop'].includes(m.host)&&op(m.operationId))return m;
  if((m.type==='progress'||m.type==='error'||m.type==='cancelled')&&text(m.message)&&op(m.operationId))return m;
  if(m.type==='diagnostics'&&text(m.text)&&op(m.operationId)&&(m.kind===undefined||m.kind==='layout'||m.kind==='operation'))return m;
  if(m.type==='fonts-required'&&count(m.requestId)&&op(m.operationId)&&m.prompt&&text(m.prompt.diagnostics)&&Array.isArray(m.prompt.fonts)&&Array.isArray(m.prompt.requests)){
    const font=(f:any)=>f&&text(f.family)&&text(f.style)&&(f.postScriptName===undefined||text(f.postScriptName));
    if(m.prompt.fonts.every((f:any)=>font(f)&&text(f.id))&&m.prompt.requests.every((r:any)=>r&&text(r.key)&&font(r.source)&&['missing','ambiguous'].includes(r.reason)&&Array.isArray(r.candidates)&&r.candidates.every(text)&&(r.suggested===undefined||text(r.suggested))&&(r.hint===undefined||text(r.hint))))return m;
  }
  if(m.type==='prepared'&&text(m.text)&&isPsBridgeText(m.text)&&count(m.count)&&issues(m.issues)&&op(m.operationId))return m;
  if(m.type==='rasterization-required'&&text(m.operationId)&&m.operationId&&issues(m.issues)&&m.issues.length&&m.issues.every((i:Issue)=>i.severity==='warning'))return m;
  if(m.type==='copy-package'&&m.package&&typeof m.package==='object'&&op(m.operationId))return m; // Full schema validation runs in the UI codec.
  if(m.type==='blocked'&&text(m.message)&&issues(m.issues)&&op(m.operationId))return m;
  if(m.type==='complete'&&count(m.count)&&issues(m.issues)&&op(m.operationId))return m;
}
