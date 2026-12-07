import { mountPanel } from './panel';
import type { ClientMessage } from '../shared/messages';
const mode=new URLSearchParams(location.search).get('state')||'empty';
const panel=mountPanel(new URLSearchParams(location.search).get('host')==='photoshop'?'photoshop':'jsdesign',async(message:ClientMessage)=>{
  if(message.type==='prepare-copy'){
    panel.receive({type:'progress',message:'正在检查示例画板…'});
    panel.receive({type:'blocked',message:'以下内容需要处理。本次未复制。此处为界面演示。',issues:[{severity:'error',code:'MASK_UNSUPPORTED',nodeId:'demo-mask',nodeName:'商品图片 / 蒙版',message:'蒙版尚未通过双向原生转换验证，避免丢失编辑能力。'},{severity:'error',code:'FONT_MISSING',nodeId:'demo-text',nodeName:'活动标题',message:'缺少源字体，请安装字体或在源端替换。'}]});
  } else if(message.type==='confirm-fonts')panel.receive({type:'complete',count:8,issues:[{severity:'warning',code:'FONT_SUBSTITUTED',nodeId:'demo',nodeName:'标题（示例）',message:'已按确认替换为目标字体，文字仍可编辑，排版可能变化。'}]});
  else if(message.type==='cancel-fonts')panel.receive({type:'cancelled',message:'已取消导入，尚未创建图层。'});
  else if(message.type==='paste')panel.receive({type:'error',message:'这是独立界面预览，图层操作需要在即时设计或 Photoshop 内运行。'});
});
panel.receive({type:'selection',count:mode==='empty'?0:1,name:mode==='empty'?'选择画板或图层':'示例画板 / 标题',host:'jsdesign'});
if(mode==='blocked')document.getElementById('copy')?.click();
if(mode==='success')panel.receive({type:'complete',count:24,issues:[]});
const label=document.createElement('div');label.textContent='界面预览 · 示例数据';label.style.cssText='margin-top:16px;color:var(--muted);font-size:11px';document.querySelector('.panel')!.appendChild(label);

if(mode==='fonts'||mode==='fonts-empty')panel.receive({type:'fonts-required',requestId:1,prompt:{requests:[{key:'demo-light',source:{family:'思源黑体 CN',style:'Light'},reason:'missing',candidates:[],suggested:'available-r',hint:'同字族的近似字重，确认后才替换'},{key:'demo-bold',source:{family:'SourceHanSansCNVeryLongFontFamilyNameForOverflowCheck',style:'Bold'},reason:'ambiguous',candidates:[]}],fonts:mode==='fonts-empty'?[]:[{id:'available-r',family:'Source Han Sans CN',style:'Regular'},{id:'available-b',family:'Source Han Sans CN',style:'Bold'}],diagnostics:'{"demo":true,"availableCount":2}'}});
