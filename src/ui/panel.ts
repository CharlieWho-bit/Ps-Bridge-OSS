import type { ClientMessage, HostMessage } from '../shared/messages';
import { isPsBridgeText } from '../shared/messages';
import type { Issue } from '../shared/model';
import type { FontPrompt } from '../shared/fonts';
import { beginOperation, recordStage, finishOperation, setDiagnosticVersion } from '../shared/diagnostics';
declare const __PS_BRIDGE_VERSION__:string;
type CopyDialogOptions={title:string;resize:'none';size:{width:number;height:number};lockDocumentFocus:boolean};
type UxpCopyDialog={
  showModal?:(options:CopyDialogOptions)=>Promise<string>;
  uxpShowModal?:(options:CopyDialogOptions)=>Promise<string>;
  close:(value:string)=>void;
};

export function mountPanel(host:'jsdesign'|'photoshop',send:(message:ClientMessage)=>void|Promise<void>,options:{isHostBusy?:()=>boolean}={}) {
  const hostBusy=options.isHostBusy||(()=>false);
  let version='';
  try{version=__PS_BRIDGE_VERSION__;setDiagnosticVersion(version);}catch{}
  const byId=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
  const copy=byId<HTMLButtonElement>('copy'),copyLabel=byId<HTMLElement>('copy-label'),paste=byId<HTMLButtonElement>('paste'),input=byId<HTMLTextAreaElement>('paste-input');
  const newArtboard=byId<HTMLInputElement>('new-artboard'),smartFallback=byId<HTMLInputElement>('smart-fallback'),replaceExisting=byId<HTMLInputElement>('replace-existing');
  const optionsToggle=byId<HTMLButtonElement>('options-toggle'),optionsDrawer=byId<HTMLElement>('options-drawer'),optionsSummary=byId<HTMLElement>('options-summary');
  const progressTrack=byId<HTMLElement>('progress-track'),progressFill=byId<HTMLElement>('progress-fill');
  const cancelButton=byId<HTMLButtonElement>('cancel-operation');
  const elapsedLabel=byId('operation-elapsed');
  const preferenceKey=`psbridge.fontMappings.${host}`;
  const optionPrefKey=`psbridge.options.${host}`;
  let fontPreferences:Record<string,string>=Object.create(null),pendingRemember:Record<string,string>|undefined;
  try{const raw=JSON.parse(localStorage.getItem(preferenceKey)||'{}');if(raw&&typeof raw==='object'&&!Array.isArray(raw))for(const key of Object.keys(raw).slice(-200))if(typeof raw[key]==='string')fontPreferences[key]=raw[key];}catch{}
  try{
    const saved=JSON.parse(localStorage.getItem(optionPrefKey)||'null');
    if(saved&&typeof saved==='object'){
      if(typeof saved.smartFallback==='boolean'&&smartFallback)smartFallback.checked=saved.smartFallback;
      if(typeof saved.newArtboard==='boolean'&&newArtboard)newArtboard.checked=saved.newArtboard;
      if(typeof saved.replaceExisting==='boolean'&&replaceExisting)replaceExisting.checked=saved.replaceExisting;
    }
  }catch{}
  function saveOptions(){
    try{localStorage.setItem(optionPrefKey,JSON.stringify({smartFallback:smartFallback?.checked??true,newArtboard:newArtboard?.checked??true,replaceExisting:replaceExisting?.checked??true}));}catch{}
    refreshOptionsSummary();
  }
  function refreshOptionsSummary(){
    if(!optionsSummary)return;
    const parts:string[]=[smartFallback?.checked!==false?'自动转图':'严格模式'];
    if(host==='jsdesign'){
      parts.push(newArtboard?.checked!==false?'原尺寸画板':'散层粘贴');
      if(replaceExisting?.checked!==false)parts.push('原地更新');
    }
    optionsSummary.textContent=parts.join(' · ');
  }
  for(const checkbox of [smartFallback,newArtboard,replaceExisting])checkbox?.addEventListener('change',saveOptions);
  optionsToggle?.addEventListener('click',()=>{
    const open=optionsToggle.getAttribute('aria-expanded')==='true';
    optionsToggle.setAttribute('aria-expanded',String(!open));
    if(optionsDrawer)optionsDrawer.style.display=open?'none':'';
    optionsToggle.textContent=open?'选项':'收起';
  });
  function savePreferences(){try{const keys=Object.keys(fontPreferences).slice(-200);const kept:Record<string,string>=Object.create(null);for(const key of keys)kept[key]=fontPreferences[key];fontPreferences=kept;localStorage.setItem(preferenceKey,JSON.stringify(fontPreferences));}catch{}}
  let busy=false,selected=0,prepared:string|null=null,preparedCount=0,preparedIssues:Issue[]=[],fallbackCopy:string|null=null,fallbackWritten=false,canLocate=false,operationStarted=0;
  // The panel owns the operation id for user-initiated actions. Every host
  // reply carries it back, so a late reply from an earlier action is ignored.
  let operationId:string|undefined,finishedOperationId:string|undefined,operationTimer:ReturnType<typeof setInterval>|undefined,cancelRequested=false;
  let operationDirection:'copy'|'paste'|undefined,rasterizationState:'idle'|'waiting'|'answered'='idle';
  let rasterizationDialog:UxpCopyDialog|undefined;
  const show=(id:string,visible:boolean)=>{const el=byId(id);if(el)el.style.display=visible?'':'none';};
  byId('host-name').textContent=`${host==='jsdesign'?'即时设计':'Photoshop'}${version?' · '+version:''}`;
  show('paste-options',host==='jsdesign');
  show('replace-option',host==='jsdesign');
  refreshOptionsSummary();
  function updateProgress(kind:string,message:string){
    if(!progressTrack||!progressFill)return;
    if(kind!=='busy'){progressTrack.style.display='none';progressFill.className='progress-fill';progressFill.style.width='0%';return;}
    progressTrack.style.display='';
    const match=/(\d+)\s*\/\s*(\d+)/.exec(message);
    if(match){
      const cur=Number(match[1]),tot=Number(match[2]);
      const pct=tot>0?Math.max(6,Math.min(100,Math.round(cur/tot*100))):35;
      progressFill.className='progress-fill';progressFill.style.width=`${pct}%`;
    }else{
      progressFill.className='progress-fill indeterminate';progressFill.style.width='';
    }
  }
  function state(title:string,message:string,kind='neutral') {show('receipt',true);byId('receipt').className=`receipt ${kind}`;byId('receipt-title').textContent=title;const statusEl=byId('status');statusEl.textContent=message;statusEl.style.display=message?'':'none';updateProgress(kind,message);}
  function clearReceipt(){show('receipt',false);byId('receipt').className='receipt neutral';byId('receipt-title').textContent='';const statusEl=byId('status');statusEl.textContent='';statusEl.style.display='none';show('receipt-detail',false);updateProgress('neutral','');}
  function buttons(){copy.disabled=busy||(host==='photoshop'&&selected===0);paste.disabled=busy;newArtboard.disabled=busy;if(smartFallback)smartFallback.disabled=busy;if(replaceExisting)replaceExisting.disabled=busy;cancelButton.disabled=cancelRequested;const label=prepared?'点击复制':'复制';if(copyLabel)copyLabel.textContent=label;else copy.textContent=label;}
  function tick(){
    if(!operationStarted)return;
    const seconds=Math.floor((Date.now()-operationStarted)/1000);
    elapsedLabel.textContent=`${seconds}s`;
  }
  function startTimer(){
    stopTimer();
    show('operation-actions',true);
    if(typeof setInterval!=='function')return;
    tick();operationTimer=setInterval(tick,1000);
  }
  function stopTimer(){if(operationTimer!==undefined){clearInterval(operationTimer);operationTimer=undefined;}}
  function begin(direction:'copy'|'paste'){
    operationId=beginOperation(host,direction);
    operationDirection=direction;
    rasterizationState='idle';
    finishedOperationId=undefined;
    operationStarted=Date.now();cancelRequested=false;
    recordStage(`panel:${direction}-start`,{selection:selected});
    show('operation-actions',true);buttons();startTimer();
    return operationId;
  }
  function endWhenDone(){
    stopTimer();cancelRequested=false;operationStarted=0;operationDirection=undefined;show('operation-actions',false);elapsedLabel.textContent='';
  }
  function end(outcome:'success'|'blocked'|'error'|'cancelled'){
    if(outcome==='success')recordStage('panel:success');
    if(operationId)finishedOperationId=operationId;
    finishOperation(outcome);
    endWhenDone();
  }
  cancelButton.addEventListener('click',()=>{
    if(!busy||!operationId||cancelRequested||(host==='photoshop'&&prepared))return;
    cancelRequested=true;buttons();recordStage('panel:cancel-requested');
    // Never unlock the panel here: node creation can only be stopped between
    // host steps, and the result is reported after rollback has completed.
    state('取消中','','busy');
    send({type:'cancel-operation',operationId});
  });
  function closeRasterization(){
    if(rasterizationState!=='waiting')return;
    rasterizationState='answered';
    show('copy-confirmation',false);
    byId('copy-confirmation-items').textContent='';
  }
  function askRasterization(issues:Issue[]){
    rasterizationState='waiting';
    recordStage('panel:rasterization-required',{issues:issues.length});
    stopTimer();show('operation-actions',false);
    state('等待确认','');
    const list=byId('copy-confirmation-items');
    list.textContent='';
    for(const issue of issues){
      const row=document.createElement('div');
      row.className='issue warning';row.setAttribute('role','listitem');
      const name=document.createElement('strong');
      name.className='issue-source';name.textContent=issue.nodeName;
      const description=document.createElement('p');
      description.className='issue-message';description.textContent=issue.message;
      row.appendChild(name);row.appendChild(description);list.appendChild(row);
    }
    show('copy-confirmation',true);
  }
  function finishRasterizationPrompt(confirmed:boolean){
    closeRasterization();
    recordStage(confirmed?'panel:rasterization-confirm':'panel:rasterization-cancel');
    if(confirmed){
      startTimer();state('处理中','','busy');
    }else{
      cancelRequested=true;state('取消中','','busy');
    }
  }
  function decideRasterization(confirmed:boolean){
    if(rasterizationState!=='waiting'||!operationId)return;
    if(rasterizationDialog){rasterizationDialog.close(confirmed?'confirm':'cancel');return;}
    finishRasterizationPrompt(confirmed);
    return send({type:confirmed?'confirm-rasterization':'cancel-rasterization',operationId});
  }
  async function confirmRasterizationInDialog(issues:Issue[]){
    const confirmation=byId('copy-confirmation'),parent=confirmation.parentNode!,next=confirmation.nextSibling;
    const cancel=byId('copy-cancel');
    const element=document.createElement('dialog'),dialog=element as unknown as UxpCopyDialog;
    const open=dialog.uxpShowModal??dialog.showModal;
    if(!open)throw new Error('当前宿主无法显示复制确认对话框。');
    element.className='copy-dialog';element.setAttribute('aria-labelledby','copy-confirmation-title');
    document.body.appendChild(element);
    element.appendChild(confirmation);
    cancel.setAttribute('autofocus','');
    rasterizationDialog=dialog;
    let confirmed=false;
    try{
      askRasterization(issues);
      const closed=open.call(dialog,{title:'Ps Bridge · 确认复制',resize:'none',size:{width:380,height:420},lockDocumentFocus:true});
      if(typeof closed?.then!=='function')throw new Error('当前宿主无法显示复制确认对话框。');
      confirmed=await closed==='confirm';
    }catch(error){
      const code=(error as {code?:unknown}|null)?.code;
      const canceled=(element.constructor as {rejectionReasons?:{reasonCanceled?:unknown}}).rejectionReasons?.reasonCanceled;
      if(error!=='reasonCanceled'&&code!=='reasonCanceled'&&(canceled===undefined||code!==canceled))throw error;
    }finally{
      rasterizationDialog=undefined;
      cancel.removeAttribute('autofocus');
      parent.insertBefore(confirmation,next);element.parentNode?.removeChild(element);
      closeRasterization();
    }
    finishRasterizationPrompt(confirmed);
    return confirmed;
  }
  byId('copy-confirm').addEventListener('click',()=>decideRasterization(true));
  byId('copy-cancel').addEventListener('click',()=>decideRasterization(false));
  const GROUPABLE_INFO_CODES=new Set(['STYLE_EXPERIMENTAL','FRAME_AS_GROUP','TEXT_API_LIMIT','INSTANCE_AS_LAYERS']);
  const SILENT_INFO_CODES=new Set(['MASK_NATIVE','COLOR_OVERLAY_FILL','WHITE_FILL_MASK','FRAME_IMAGE_AS_LAYER']);
  const skippedLayer=(item:Issue)=>['NODE_CREATE_FAILED','RASTER_SKIPPED','PIXEL_REGION_UNREADABLE'].includes(item.code);
  function issuePriority(item:Issue):number {
    if(item.severity==='error')return 0;
    if(skippedLayer(item)||item.code==='REPLACE_IN_PLACE_SKIPPED')return 1;
    if(item.code==='RASTERIZED')return 2;
    if(item.code==='REPLACED_IN_PLACE')return 3;
    if(item.code==='FONT_SUBSTITUTED')return 4;
    return 5;
  }
  function report(rawIssues:Issue[]) {
    const issues=rawIssues.filter(i=>i.severity==='error'||!SILENT_INFO_CODES.has(i.code));
    const list=byId('report-items');list.textContent='';show('report',issues.length>0);
    if(!issues.length)return;
    const errors=issues.filter(i=>i.severity==='error').length;
    const rasters=issues.filter(i=>i.code==='RASTERIZED').length;
    const skipped=issues.filter(skippedLayer).length;
    if(errors){
      byId('report-label').textContent=`需要处理 · ${errors} 项${issues.length>errors?`（含 ${issues.length-errors} 条提示）`:''}`;
    }else{
      const parts:string[]=[];
      if(skipped)parts.push(`跳过 ${skipped}`);
      if(rasters)parts.push(`转图 ${rasters}`);
      const others=issues.length-rasters-skipped;
      if(others)parts.push(`提示 ${others}`);
      byId('report-label').textContent=`转换报告 · ${parts.join(' · ')||`${issues.length} 项`}`;
    }
    const sorted=[...issues].sort((a,b)=>issuePriority(a)-issuePriority(b));
    const groupedCounts=new Map<string,Issue[]>();
    for(const item of sorted){
      if(item.severity==='warning'&&GROUPABLE_INFO_CODES.has(item.code)){
        const bucket=groupedCounts.get(item.code)||[];
        bucket.push(item);groupedCounts.set(item.code,bucket);
      }
    }
    const renderedGroups=new Set<string>();
    for(const item of sorted){
      const bucket=item.severity==='warning'?groupedCounts.get(item.code):undefined;
      if(bucket&&bucket.length>=3){
        if(renderedGroups.has(item.code))continue;
        renderedGroups.add(item.code);
        const row=document.createElement('div');row.className='issue warning';
        const tag=document.createElement('span');tag.className='issue-type';tag.textContent='汇总';
        const name=document.createElement('span');name.className='issue-source';name.textContent=`${bucket.length} 个图层`;
        const message=document.createElement('p');message.className='issue-message';message.textContent=item.message;
        row.appendChild(tag);row.appendChild(name);row.appendChild(message);list.appendChild(row);
        continue;
      }
      const row=document.createElement('div');row.className=`issue ${item.severity}`;
      const tag=document.createElement('span');tag.className='issue-type';
      tag.textContent=item.severity==='error'?'未转换':item.code==='RASTERIZED'?'已转图':item.code==='REPLACED_IN_PLACE'?'已更新':item.code==='REPLACE_IN_PLACE_SKIPPED'?'另行粘贴':skippedLayer(item)?'已跳过':'提示';
      const name=document.createElement(canLocate?'button':'span');name.className=canLocate?'issue-name':'issue-source';name.textContent=item.nodeName;
      if(canLocate){name.title='定位源图层';name.addEventListener('click',()=>send({type:'select-node',id:item.nodeId}));}
      const message=document.createElement('p');message.className='issue-message';message.textContent=item.message;row.appendChild(tag);row.appendChild(name);row.appendChild(message);list.appendChild(row);
    }
    byId('report-toggle').setAttribute('aria-expanded','true');show('report-items',true);byId('report-action').textContent='收起';
  }
  async function write(text:string) {
    try {if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);return;}}catch{}
    const clip:any=navigator.clipboard;if(clip?.setContent){await clip.setContent({'text/plain':text});return;}
    // User-initiated legacy copy is a fallback for sandboxed browser plugin iframes.
    fallbackCopy=text;fallbackWritten=false;let ok=false;try{ok=document.execCommand('copy')&&fallbackWritten;}finally{fallbackCopy=null;}
    if(!ok)throw new Error('请保持面板聚焦，再点击复制或按 ⌘C。');
  }
  const download=byId('ps-download');
  if(download){
    const guide=byId('ps-guide');
    const toggle=byId('ps-install');
    const url=byId<HTMLTextAreaElement>('ps-url');
    const status=byId('ps-url-status');
    function showGuide(open:boolean){
      guide.hidden=!open;
      toggle.setAttribute('aria-expanded',String(open));
      if(open)guide.scrollIntoView?.({block:'nearest'});
    }
    download.addEventListener('click',()=>showGuide(true));
    toggle.addEventListener('click',()=>showGuide(guide.hidden));
    byId('ps-copy-url')?.addEventListener('click',async()=>{
      try{
        await write(url.value);
        url.hidden=true;
        status.textContent='已复制，请粘贴到浏览器地址栏。';
      }catch{
        status.textContent='请手动复制下方链接。';
        url.hidden=false;
        url.focus();
        url.select();
      }
    });
  }
  const copied=()=>{const seconds=operationStarted?((Date.now()-operationStarted)/1000).toFixed(1):'';state('已复制','','success');show('receipt-detail',true);const rasters=preparedIssues.filter(i=>i.code==='RASTERIZED').length;const parts=[`${preparedCount} 层`];if(rasters)parts.push(`含 ${rasters} 转图`);if(seconds)parts.push(`${seconds}s`);byId('receipt-detail').textContent=parts.join(' · ');
    if(operationId){finishOperation('success');finishedOperationId=operationId;}
    busy=false;prepared=null;preparedIssues=[];buttons();endWhenDone();};
  let fontPrompt:{id:number;prompt:FontPrompt}|undefined;
  const choices:Record<string,string>=Object.create(null);
  function closeFonts(){fontPrompt=undefined;show('font-resolution',false);byId('font-requests').textContent='';}
  function fontLabel(face:{id:string;family:string;style:string;postScriptName?:string},all:FontPrompt['fonts'],suggested?:string){
    const duplicate=all.some(other=>other.id!==face.id&&other.family===face.family&&other.style===face.style);
    return `${face.family} / ${face.style}${duplicate&&face.postScriptName?' · '+face.postScriptName:''}${suggested===face.id?'（建议）':''}`;
  }
  function askFonts(id:number,prompt:FontPrompt){
    fontPrompt={id,prompt};for(const key of Object.keys(choices))delete choices[key];
    busy=true;cancelRequested=false;stopTimer();show('operation-actions',false);buttons();show('font-resolution',true);show('font-diagnostics',false);byId('font-diagnostic-status').textContent='';
    state('需要确认字体',`${prompt.requests.length} 种缺失字体`);
    const fontHint=byId('font-hint');
    fontHint.textContent=prompt.fonts.length?'':'没有可用字体，请检查字体服务后重试。';
    fontHint.style.display=prompt.fonts.length?'none':'';
    const list=byId('font-requests');list.textContent='';
    const confirm=byId<HTMLButtonElement>('font-confirm');confirm.disabled=true;
    const applyAll=byId<HTMLButtonElement>('font-apply-suggested');
    const suggestedEntries:Array<()=>void>=[];
    for(const [index,request] of prompt.requests.entries()){
      const row=document.createElement('div');row.className='font-row';
      const source=document.createElement('p');source.className='font-source';source.textContent=`${request.source.family} / ${request.source.style}`;
      const picker=document.createElement('div');picker.className='font-combobox';
      const field=document.createElement('input');field.type='text';field.id=`font-target-${index}`;field.autocomplete='off';field.placeholder='搜索替换字体';field.disabled=!prompt.fonts.length;
      field.setAttribute('aria-label',`${request.source.family} / ${request.source.style} 替换为`);
      field.setAttribute('role','combobox');field.setAttribute('aria-expanded','false');field.setAttribute('aria-controls',`font-options-${index}`);field.setAttribute('aria-autocomplete','list');
      const hint=document.createElement('p');hint.className='font-result';hint.id=`font-results-${index}`;hint.style.display='none';field.setAttribute('aria-describedby',hint.id);
      const options=document.createElement('div');options.className='font-options';options.id=`font-options-${index}`;options.setAttribute('role','listbox');options.style.display='none';
      options.setAttribute('aria-label',`${request.source.family} / ${request.source.style} 可用字体`);
      const chosen=()=>prompt.fonts.find(face=>face.id===choices[request.key]);
      const labelOf=(face:{id:string;family:string;style:string;postScriptName?:string})=>fontLabel(face,prompt.fonts,request.suggested);
      let active=-1,optionNodes:HTMLElement[]=[];
      const grouped=(query:string)=>{
        const matches=query?prompt.fonts.filter(face=>`${face.family} ${face.style} ${face.postScriptName||''}`.toLowerCase().includes(query)):prompt.fonts;
        if(query)return [{title:`匹配 · ${matches.length}`,faces:matches.slice(0,100)}];
        const known=prompt.fonts.find(face=>face.id===fontPreferences[request.key]);
        const near=new Set<string>([...(request.candidates||[]),...(request.suggested?[request.suggested]:[])]);
        const suggested=prompt.fonts.filter(face=>near.has(face.id));
        const sameFamily=prompt.fonts.filter(face=>face.family===request.source.family&&!near.has(face.id));
        const used=new Set<string>([...suggested,...sameFamily,...(known?[known]:[])].map(face=>face.id));
        const other=prompt.fonts.filter(face=>!used.has(face.id));
        return [
          {title:'已记住',faces:known?[known]:[]},
          {title:'建议',faces:[...suggested,...sameFamily]},
          {title:'全部字体',faces:other},
        ].filter(group=>group.faces.length);
      };
      const render=(query:string)=>{
        options.textContent='';optionNodes=[];active=-1;const groups=grouped(query.trim().toLowerCase());let shown=0;
        for(const group of groups){
          if(shown>=100)break;
          const head=document.createElement('div');head.className='font-group';head.textContent=group.title;options.appendChild(head);
          for(const face of group.faces){
            if(shown>=100)break;shown++;
            const option=document.createElement('button');option.type='button';option.className='font-option';option.id=`font-option-${index}-${shown}`;option.setAttribute('role','option');option.setAttribute('data-font-id',face.id);
            option.setAttribute('aria-selected',choices[request.key]===face.id?'true':'false');option.textContent=labelOf(face);option.title=labelOf(face);
            option.addEventListener('click',()=>{choices[request.key]=face.id;field.value=labelOf(face);close();hint.textContent='';hint.style.display='none';confirm.disabled=!prompt.requests.every(item=>!!choices[item.key]);});
            options.appendChild(option);optionNodes.push(option);
          }
        }
        if(!shown){const empty=document.createElement('div');empty.className='font-group';empty.textContent='无匹配字体';options.appendChild(empty);}
      };
      let suppressOpen=false;
      const open=()=>{
        if(!prompt.fonts.length)return;
        const selected=chosen();
        render(selected&&field.value===labelOf(selected)?'':field.value);
        options.style.display='';field.setAttribute('aria-expanded','true');
      };
      const close=(restore=false)=>{
        suppressOpen=true;
        options.style.display='none';field.setAttribute('aria-expanded','false');active=-1;
        field.removeAttribute('aria-activedescendant');
        optionNodes.forEach(node=>node.classList.remove('active'));
        if(restore){const selected=chosen();field.value=selected?labelOf(selected):'';}
        try{if(document.activeElement!==field)field.focus();}catch{}
        suppressOpen=false;
        if(restore){hint.textContent='';hint.style.display='none';}
      };
      const move=(step:number)=>{
        if(options.style.display==='none')open();
        if(!optionNodes.length)return;
        active=(active+step+optionNodes.length)%optionNodes.length;
        optionNodes.forEach((node,position)=>node.classList.toggle('active',position===active));
        field.setAttribute('aria-activedescendant',optionNodes[active].id||'');
        try{optionNodes[active].scrollIntoView({block:'nearest'});}catch{}
      };
      field.addEventListener('focus',()=>{if(!suppressOpen)open();});
      field.addEventListener('click',()=>{if(!suppressOpen)open();});
      field.addEventListener('input',()=>{
        // Typing means the previous pick is no longer what the box shows.
        const selected=chosen();
        if(selected&&field.value!==labelOf(selected)){delete choices[request.key];confirm.disabled=true;}
        render(field.value);options.style.display='';field.setAttribute('aria-expanded','true');
        hint.textContent=optionNodes.length?'':'无匹配字体';
        hint.style.display=optionNodes.length?'none':'';
      });
      field.addEventListener('keydown',event=>{
        if(event.key==='ArrowDown'){event.preventDefault();move(1);}
        else if(event.key==='ArrowUp'){event.preventDefault();move(-1);}
        else if(event.key==='Enter'){if(active>=0&&optionNodes[active]){event.preventDefault();optionNodes[active].click();}else if(optionNodes.length===1){event.preventDefault();optionNodes[0].click();}}
        else if(event.key==='Escape'){close(true);}
      });
      const applySuggested=()=>{
        if(!request.suggested)return;
        const face=prompt.fonts.find(f=>f.id===request.suggested);
        if(!face)return;
        choices[request.key]=face.id;field.value=labelOf(face);close();
        hint.textContent='';hint.style.display='none';
        confirm.disabled=!prompt.requests.every(item=>!!choices[item.key]);
      };
      if(request.suggested&&prompt.fonts.some(face=>face.id===request.suggested)){
        suggestedEntries.push(applySuggested);
        choices[request.key]=request.suggested;field.value=labelOf(chosen()!);
      }
      picker.appendChild(field);picker.appendChild(options);
      row.appendChild(source);row.appendChild(picker);row.appendChild(hint);list.appendChild(row);
    }
    if(applyAll){
      applyAll.style.display=suggestedEntries.length?'':'none';
      applyAll.onclick=()=>{for(const fn of suggestedEntries)fn();};
    }
    confirm.disabled=!prompt.requests.length||!prompt.requests.every(item=>!!choices[item.key]);
    try{byId('font-resolution').scrollIntoView(true);}catch{}
  }
  byId('font-confirm').addEventListener('click',()=>{if(!fontPrompt)return;const requestId=fontPrompt.id,selected={...choices};pendingRemember=byId<HTMLInputElement>('font-remember').checked?selected:undefined;closeFonts();recordStage('panel:font-confirm',{count:Object.keys(selected).length});startTimer();state('处理中','','busy');send({type:'confirm-fonts',requestId,choices:selected,operationId});});
  byId('font-retry').addEventListener('click',()=>{if(!fontPrompt)return;const requestId=fontPrompt.id;closeFonts();recordStage('panel:font-retry');startTimer();state('检查字体','','busy');send({type:'retry-fonts',requestId,operationId});});
  byId('font-cancel').addEventListener('click',()=>{if(!fontPrompt)return;const requestId=fontPrompt.id;closeFonts();cancelRequested=true;recordStage('panel:font-cancel');state('取消中','','busy');send({type:'cancel-fonts',requestId,operationId});});
  byId('font-diagnose').addEventListener('click',async()=>{
    if(!fontPrompt)return;const text=fontPrompt.prompt.diagnostics;
    try{await write(text);byId('font-diagnostic-status').textContent='已复制字体诊断。';}
    catch{const field=byId<HTMLTextAreaElement>('font-diagnostics');field.value=text;show('font-diagnostics',true);byId('font-diagnostic-status').textContent='请全选复制下方内容。';field.focus();try{field.select();}catch{}}
  });
  byId('font-forget').addEventListener('click',()=>{if(busy)return;fontPreferences=Object.create(null);savePreferences();byId('diagnostic-status').textContent='字体记忆已清除。';});
  byId('layout-diagnose').addEventListener('click',()=>send({type:'layout-diagnostics'}));
  byId('operation-diagnose').addEventListener('click',()=>send({type:'operation-diagnostics'}));
  function startCopy(fromMenu?:true){
    if(busy)return;
    if(hostBusy()){state('处理中','请等待当前操作完成。');return;}
    busy=true;canLocate=true;prepared=null;begin('copy');show('receipt-detail',false);report([]);
    state('读取中','','busy');
    const autoFallback=smartFallback?smartFallback.checked:true;
    return send(fromMenu?{type:'prepare-copy',operationId,fromMenu,autoFallback}:{type:'prepare-copy',operationId,autoFallback});
  }
  copy.addEventListener('click',async()=>{
    if(busy)return;
    if(prepared){busy=true;buttons();try{await write(prepared);copied();}catch(e){busy=false;buttons();state('数据已准备',e instanceof Error?e.message:'点击按钮或按 ⌘C 复制。');}return;}
    return startCopy();
  });
  const pasteText=(text:string)=>{if(busy)return;if(hostBusy()){state('处理中','请等待当前操作完成。');return;}busy=true;canLocate=false;pendingRemember=undefined;prepared=null;begin('paste');recordStage('panel:clipboard-bytes',{characters:text.length});buttons();show('paste-fallback',false);show('receipt-detail',false);report([]);state('导入中','','busy');const autoFallback=smartFallback?smartFallback.checked:true;const replace=host==='jsdesign'&&replaceExisting?replaceExisting.checked:false;return send({type:'paste',text,newArtboard:host==='jsdesign'&&newArtboard.checked,autoFallback,replaceExisting:replace,fontPreferences,operationId});};
  async function pasteFromClipboard(){
    if(busy)return;
    if(hostBusy()){state('处理中','请等待当前操作完成。');return;}
    let text:string|undefined;
    const clip=navigator.clipboard as (Clipboard&{getContent?:()=>Promise<Record<string,string|Blob>>})|undefined;
    if(clip?.getContent){
      try{const value=(await clip.getContent())?.['text/plain'];text=typeof value==='string'?value:await value?.text?.();}catch{}
    }
    if(!text&&clip?.readText){
      try{text=await clip.readText();}catch{}
    }
    if(typeof text==='string')return pasteText(text);
    show('paste-fallback',true);state('请按 ⌘V 粘贴','');input.focus();
  }
  paste.addEventListener('click',pasteFromClipboard);
  input.addEventListener('paste',event=>{const text=event.clipboardData?.getData('text/plain');if(text){event.preventDefault();input.value='';pasteText(text);}});
  input.addEventListener('input',()=>{const text=input.value;if(isPsBridgeText(text)){input.value='';pasteText(text);}});
  document.addEventListener('copy',event=>{const data=fallbackCopy??prepared;if(data&&(fallbackCopy!==null||document.activeElement===copy)){event.preventDefault();if(fallbackCopy===null&&busy)return;if(!event.clipboardData)return;event.clipboardData.setData('text/plain',data);if(fallbackCopy!==null)fallbackWritten=true;else copied();}});
  byId('report-toggle').addEventListener('click',()=>{const open=byId('report-toggle').getAttribute('aria-expanded')==='true';byId('report-toggle').setAttribute('aria-expanded',String(!open));show('report-items',!open);byId('report-action').textContent=open?'展开':'收起';});
  byId('help-toggle').addEventListener('click',()=>{const open=byId('help-toggle').getAttribute('aria-expanded')==='true';byId('help-toggle').setAttribute('aria-expanded',String(!open));show('help',!open);if(!open)try{byId('help').scrollIntoView(false);}catch{}});
  async function receive(message:HostMessage) {
    if(message.type==='diagnostics'){
      const operationReport=message.kind==='operation';
      try{await write(message.text);byId('diagnostic-status').textContent=operationReport?'已复制操作诊断。':'已复制布局诊断。';}
      catch{const field=byId<HTMLTextAreaElement>('layout-diagnostics');field.value=message.text;show('layout-diagnostics',true);byId('diagnostic-status').textContent='请全选复制下方内容。';field.focus();try{field.select();}catch{}}
      return;
    }
    if(host==='photoshop'&&(message.type==='prepared'||message.type==='rasterization-required')&&
        (!busy||operationDirection!=='copy'||message.operationId!==operationId))return;
    // A foreign id while the panel is busy is stale. Ignore late replies from
    // the completed operation and otherwise adopt the host's operation id.
    if(message.operationId){
      if(message.operationId!==operationId){
        if(busy)return;
        if(message.operationId===finishedOperationId)return;
        operationId=message.operationId;
        if(message.type==='progress'){busy=true;operationStarted=Date.now();cancelRequested=false;buttons();startTimer();}
      }else if(message.operationId===finishedOperationId)return;
    }
    if(message.type==='complete'&&pendingRemember){Object.assign(fontPreferences,pendingRemember);savePreferences();pendingRemember=undefined;}
    if(message.type==='error'||message.type==='blocked'||message.type==='cancelled')pendingRemember=undefined;
    if(message.type==='error'||message.type==='blocked'||message.type==='cancelled'||message.type==='complete')closeRasterization();
    if(message.type==='selection'){selected=message.count;prepared=null;byId('selection-name').textContent=message.name;byId('selection-count').textContent=selected?`${selected} 项`:'';buttons();}
    else if(message.type==='progress'){if(rasterizationState!=='waiting')state('处理中',message.message,'busy');}
    else if(message.type==='rasterization-required'){
      if(host==='photoshop'&&!cancelRequested&&rasterizationState==='idle'){
        askRasterization(message.issues);
        const confirmation=byId('copy-confirmation');
        try{confirmation.scrollIntoView(true);}catch{}
        try{confirmation.focus();}catch{}
      }
    }
    else if(message.type==='prepared'){
      if(host==='photoshop'&&(rasterizationState==='waiting'||prepared))return;
      if(cancelRequested&&operationId){
        busy=false;prepared=null;state('已取消','');buttons();
        finishedOperationId=operationId;finishOperation('cancelled');endWhenDone();return;
      }
      busy=true;prepared=message.text;preparedCount=message.count;preparedIssues=message.issues;report(message.issues);buttons();
      if(host==='photoshop')show('operation-actions',false);
      recordStage('panel:prepared',{nodes:message.count,issues:message.issues.length});
      try{await write(message.text);copied();}catch{busy=false;buttons();state('数据已准备','点击按钮或按 ⌘C 复制。');finishOperation('success');if(operationId)finishedOperationId=operationId;endWhenDone();}
    }else if(message.type==='fonts-required'){recordStage('panel:fonts-required',{requests:message.prompt.requests.length});stopTimer();askFonts(message.requestId,message.prompt);}
    else if(message.type==='cancelled'){const seconds=operationStarted?((Date.now()-operationStarted)/1000).toFixed(1):'';closeFonts();busy=false;prepared=null;state('已取消','');show('receipt-detail',seconds!=='');if(seconds!=='')byId('receipt-detail').textContent=`${seconds}s`;buttons();end('cancelled');}
    else if(message.type==='blocked'){closeFonts();busy=false;prepared=null;report(message.issues);state('需要处理',message.message,'error');buttons();end('blocked');}
    else if(message.type==='complete'){
      const seconds=operationStarted?((Date.now()-operationStarted)/1000).toFixed(1):'';
      closeFonts();busy=false;prepared=null;report(message.issues);
      const separate=message.issues.filter(item=>item.code==='REPLACE_IN_PLACE_SKIPPED');
      const skipped=message.issues.filter(skippedLayer).length;
      const updated=message.issues.filter(item=>item.code==='REPLACED_IN_PLACE').length;
      const rasterized=message.issues.filter(item=>item.code==='RASTERIZED').length;
      const detail=[`${message.count} 层`];
      if(updated)detail.push(`原地更新 ${updated} 画板`);
      if(separate.length)detail.push(`另行粘贴 ${separate.length} 项`);
      if(skipped)detail.push(`跳过 ${skipped} 项`);
      if(rasterized)detail.push(`含 ${rasterized} 转图`);
      if(seconds)detail.push(`${seconds}s`);
      const finalization=message.issues.find(item=>item.code==='IMPORT_FINALIZATION_FAILED');
      const status=separate[0]?.message||finalization?.message||(skipped?'部分图层已跳过，详见报告。':'');
      state('已粘贴',status,'success');show('receipt-detail',true);
      byId('receipt-detail').textContent=detail.join(' · ');buttons();end('success');
    }
    else if(message.type==='error'){closeFonts();busy=false;prepared=null;state('操作未完成',message.message,'error');buttons();end('error');}
  }
  buttons();return {receive,copySelection:()=>startCopy(true),confirmRasterizationInDialog,pasteFromClipboard,ready:()=>{if(!busy&&!prepared)send({type:'ready'});},connectionReady:()=>{if(!busy)clearReceipt();}};
}
