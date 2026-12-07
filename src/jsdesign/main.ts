// Open the panel before conversion dependencies initialize. Keep imports type-only.
import type { ClientMessage } from '../shared/messages';
declare const jsDesign:any;
declare const __html__:string;
declare function __psBridgeInitialize__(channel:string):void;

// Correlate replies with this instance of the sandboxed panel.
const channel=Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2);

try {
  // Development imports can have a runtime ID different from the manifest ID.
  // The sandbox router uses this ID to direct UI messages to the running plugin.
  const id=String(jsDesign.pluginId||'relay-design-bridge-jsdesign');
  const escaped=id.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
  const html=__html__.replace('{{PS_BRIDGE_CHANNEL}}',()=>channel).replace('{{PS_BRIDGE_PLUGIN_ID}}',()=>escaped);
  jsDesign.showUI(html,{width:352,height:600,themeColors:true});
  __psBridgeInitialize__(channel);
} catch(error) {
  const detail=error instanceof Error?error.message:String(error);
  const message=`Ps Bridge 启动失败：${detail}`;
  const report=()=>jsDesign.ui.postMessage({type:'error',message,channel});
  // Replay startup failures when the iframe is ready instead of losing the first post.
  jsDesign.ui.onmessage=(event:ClientMessage)=>{if(event.type==='ready')report();};
  try{report();}catch{}
  if(typeof jsDesign.notify==='function')jsDesign.notify(message,{error:true});
  if(typeof console!=='undefined')console.error(message);
}
