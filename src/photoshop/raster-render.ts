import { issue } from '../shared/model';
import { ConversionError, LIMITS, OperationCancelled } from '../shared/protocol';
import { psItems, rasterTree, type PsRasterLayer, type PsRasterUnit } from './raster-plan';
import type { PsHost } from './adapter';

type Bounds={left:number;top:number;right:number;bottom:number};
type RasterPixels={bounds:Bounds;bytes:Uint8Array;width:number;height:number;components:number;clippedByDocument:boolean};
type Batch=(actions:any[])=>Promise<any[]>;
const unitValue=(x:any)=>x?._value??x;
const size=(b:Bounds)=>({width:b.right-b.left,height:b.bottom-b.top});
function measured(b:any):Bounds|undefined{
  const values=[b?.left,b?.top,b?.right,b?.bottom].map(unitValue);
  if(!values.every(Number.isFinite))return;
  const [left,top,right,bottom]=values;
  if(right>left&&bottom>top)return {left,top,right,bottom};
}
const intersect=(a:Bounds,b:Bounds):Bounds=>({left:Math.max(a.left,b.left),top:Math.max(a.top,b.top),right:Math.min(a.right,b.right),bottom:Math.min(a.bottom,b.bottom)});
const union=(a:Bounds,b:Bounds):Bounds=>({left:Math.min(a.left,b.left),top:Math.min(a.top,b.top),right:Math.max(a.right,b.right),bottom:Math.max(a.bottom,b.bottom)});
const fits=(inner:Bounds,outer:Bounds)=>inner.left>=outer.left&&inner.top>=outer.top&&inner.right<=outer.right&&inner.bottom<=outer.bottom;
const outward=(b:Bounds):Bounds=>({left:Math.floor(b.left),top:Math.floor(b.top),right:Math.ceil(b.right),bottom:Math.ceil(b.bottom)});
const selectDocument=(id:number)=>({_obj:'select',_target:[{_ref:'document',_id:id}],_options:{dialogOptions:'dontDisplay'}});
const getLayer=(id:number)=>({_obj:'get',_target:[{_ref:'layer',_id:id}],_options:{dialogOptions:'dontDisplay'}});
const boundsFor=(d:any)=>measured(d.bounds)??measured(d.boundsNoEffects);
const report=(unit:PsRasterUnit,code:string,message:string)=>new ConversionError([
  issue({id:String(unit.anchor.layer.id),name:unit.name},code,message),
]);

function verifyDuplicate(original:PsRasterLayer[],copy:any[],map:Map<number,any>,verifyVisibility=true){
  if(original.length!==copy.length)throw new Error('副本图层树的数量与原文档不一致。');
  for(let i=0;i<original.length;i++){
    const source=original[i],target=copy[i];
    if(!target||source.layer.name!==target.name||source.layer.kind!==target.kind||
       !Number.isInteger(target.id)||(verifyVisibility&&source.visible!==(target.visible!==false)))
      throw new Error('副本图层树的位置、类型或可见性发生变化。');
    map.set(source.layer.id,target);
    verifyDuplicate(source.children,psItems(target.layers),map,verifyVisibility);
  }
}
function captureBounds(members:PsRasterLayer[],reveal?:PsRasterLayer){
  let area:Bounds|undefined;
  function visit(nodes:PsRasterLayer[]){
    for(const n of nodes){
      if(n.adjustment||(n!==reveal&&!n.visible))continue;
      const b=boundsFor(n.d)??measured(n.d.boundsNoMask);
      if(b)area=area?union(area,b):b;
      if(!b)visit(n.children);
    }
  }
  visit(members);
  return area;
}
function checkPixelLimit(b:Bounds){
  const {width,height}=size(b);
  if(width>32768||height>32768||width*height>LIMITS.pixels)
    throw new Error('透明 PNG 超过单张图片的像素上限，请缩小受影响的范围。');
}

async function renderInCopy(
  host:PsHost,copy:any,tree:PsRasterLayer[],mapped:Map<number,any>,unit:PsRasterUnit,batch:Batch,checkCancel:()=>void,
):Promise<RasterPixels>{
  const target=(n:PsRasterLayer)=>mapped.get(n.layer.id);
  const ancestors=new Set<PsRasterLayer>();
  let board:PsRasterLayer|undefined;
  for(let p=unit.anchor.parent;p;p=p.parent){ancestors.add(p);if(p.artboard)board=p;}
  const memberSet=new Set(unit.members);
  const sourceBounds=captureBounds(unit.members,unit.reveal);
  const compare=[...rasterTree(unit.members)].filter(n=>!n.adjustment&&boundsFor(n.d));
  if(board)compare.push(board);
  if(compare.length){
    const copies=await batch(compare.map(n=>getLayer(target(n).id)));
    for(let i=0;i<compare.length;i++){
      const n=compare[i],a=n.artboard?measured(n.d.artboard?.artboardRect):boundsFor(n.d);
      const b=n.artboard?measured(copies[i].artboard?.artboardRect):boundsFor(copies[i]);
      if(a&&(!b||Object.keys(a).some(key=>Math.abs(a[key as keyof Bounds]-b[key as keyof Bounds])>1.5)))
        throw new Error('副本图层的坐标与原文档不一致。');
    }
  }
  checkCancel();
  function visit(nodes:PsRasterLayer[]){
    for(const n of nodes){
      const layer=target(n);
      if(ancestors.has(n)){
        if(layer.visible===false)layer.visible=true;
        if(Number(layer.opacity??100)!==100)layer.opacity=100;
        // Keep the boundary between a Pass Through group and a normal group;
        // setting both to Normal would change adjustment layers' scope.
        if(n.mode!=='normal'&&n.mode!=='passThrough')
          layer.blendMode=host.constants?.BlendMode?.NORMAL??'normal';
        visit(n.children);
      }else if(memberSet.has(n)){
        if(layer.visible===false&&n===unit.reveal)layer.visible=true;
        if(unit.neutralizeMode&&n===unit.anchor)layer.blendMode=host.constants?.BlendMode?.NORMAL??'normal';
      }else if(layer.visible!==false)layer.visible=false;
    }
  }
  visit(tree);
  for(const n of rasterTree(tree)){
    const layer=target(n);
    if(ancestors.has(n)||(memberSet.has(n)&&(n.visible||n===unit.reveal))){
      if(layer.visible===false)throw new Error('无法显示副本中的合成图层。');
    }else if((!n.parent||ancestors.has(n.parent))&&(!memberSet.has(n)||!n.visible)&&layer.visible!==false){
      throw new Error('无法在副本中隐藏与本次合成无关的图层。');
    }
  }
  if(board&&unitValue(board.d.artboard.artboardBackgroundType)!==3&&board.d.artboard.artboardBackgroundType!=null){
    const id=target(board).id;
    await batch([{_obj:'editArtboardEvent',_target:[{_ref:'layer',_id:id}],
      artboard:{_obj:'artboard',artboardBackgroundType:3},changeBackground:1,_options:{dialogOptions:'dontDisplay'}}]);
    const [after]=await batch([getLayer(id)]);
    const beforeRect=measured(board.d.artboard.artboardRect),afterRect=measured(after?.artboard?.artboardRect);
    if(unitValue(after?.artboard?.artboardBackgroundType)!==3||!beforeRect||!afterRect||
       !fits(beforeRect,afterRect)||!fits(afterRect,beforeRect))
      throw new Error('无法在坐标不变的情况下将副本画板设为透明。');
  }

  const documentArea={left:0,top:0,right:Number(copy.width),bottom:Number(copy.height)};
  if(!measured(documentArea))throw new Error('无法读取副本文档的画布尺寸。');
  const boardArea=board?measured(board.d.artboard?.artboardRect):undefined;
  if(board&&!boardArea)throw new Error('无法读取原画板边界。');
  let capture=sourceBounds?outward(sourceBounds):undefined;
  let offset={left:0,top:0};
  let clippedByDocument=false;
  if(boardArea){
    capture=outward(capture?intersect(capture,boardArea):boardArea);
    if(!fits(capture,documentArea)){
      const clamped=intersect(capture,documentArea);
      if(measured(clamped)){capture=clamped;clippedByDocument=true;}
      else throw new Error('原画板部分位于 Photoshop 可合成坐标范围之外。');
    }
  }else if(capture&&!fits(capture,documentArea)){
    if([...rasterTree(tree)].some(n=>n.artboard)||typeof copy.crop!=='function')
      throw new Error('所需像素超出可合成的画布范围。');
    checkPixelLimit(capture);
    // Enlarge the temporary canvas to include overflow without moving the
    // result in bridge coordinates. Verify that Photoshop used a pixel crop.
    const expanded=union(documentArea,capture),dimensions=size(expanded);
    await copy.crop(expanded,0);
    if(Math.abs(Number(copy.width)-dimensions.width)>1||Math.abs(Number(copy.height)-dimensions.height)>1)
      throw new Error('无法在副本文档中保留画布外像素的坐标。');
    offset=expanded;
    capture={left:capture.left-offset.left,top:capture.top-offset.top,right:capture.right-offset.left,bottom:capture.bottom-offset.top};
    if(compare.length){
      const measuredCopies=await batch(compare.map(n=>getLayer(target(n).id)));
      for(let i=0;i<compare.length;i++){
        const expected=boundsFor(compare[i].d),actual=boundsFor(measuredCopies[i]);
        if(expected&&(!actual||Math.abs(actual.left+offset.left-expected.left)>1.5||Math.abs(actual.top+offset.top-expected.top)>1.5||
          Math.abs(actual.right+offset.left-expected.right)>1.5||Math.abs(actual.bottom+offset.top-expected.bottom)>1.5))
          throw new Error('扩大副本画布后图层的位置或尺寸发生变化。');
      }
    }
  }
  checkCancel();
  const request={documentID:copy.id,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',componentSize:8,applyAlpha:false};
  let image:any;
  try{
    if(capture){
      if(!measured(capture))throw new Error('所选内容在画板内没有有效范围。');
      checkPixelLimit(capture);
    }else checkPixelLimit(documentArea);
    try{image=await host.imaging.getPixels({...request,...(capture?{sourceBounds:capture}:{})});}
    catch(error){
      if(!/invalid empty image region/i.test(String(error))||!capture)throw error;
      const {width,height}=size(capture);
      const left=capture.left+offset.left,top=capture.top+offset.top;
      return {bounds:{left,top,right:left+width,bottom:top+height},width,height,components:4,bytes:new Uint8Array(width*height*4),clippedByDocument};
    }
    checkCancel();
    const data=image.imageData,bytes=await data.getData({chunky:true});
    const left=unitValue(image.sourceBounds?.left),top=unitValue(image.sourceBounds?.top);
    if(!Number.isInteger(left)||!Number.isInteger(top)||image.level>0||
       ![3,4].includes(data.components)||!Number.isInteger(data.width)||!Number.isInteger(data.height)||
       (data.componentSize!=null&&data.componentSize!==8))throw new Error('Photoshop 返回的像素没有可验证的坐标或通道数据。');
    const actual={left,top,right:left+data.width,bottom:top+data.height};
    if(!measured(actual)||!fits(actual,capture??documentArea)||
       (image.sourceBounds.right!=null&&unitValue(image.sourceBounds.right)!==actual.right)||
       (image.sourceBounds.bottom!=null&&unitValue(image.sourceBounds.bottom)!==actual.bottom))
      throw new Error('Photoshop 返回的像素范围与请求不一致。');
    checkPixelLimit(actual);
    return {bounds:{left:left+offset.left,top:top+offset.top,right:actual.right+offset.left,bottom:actual.bottom+offset.top},
      width:data.width,height:data.height,components:data.components,
      bytes:new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength).slice(),clippedByDocument};
  }finally{image?.imageData?.dispose();}
}

/** All rasters are captured from the original layer tree in a disposable document. */
export async function renderPhotoshopRasters(
  host:PsHost,source:any,tree:PsRasterLayer[],units:PsRasterUnit[],context:any,batch:Batch,checkCancel:()=>void,
  onCapture:(unit:PsRasterUnit)=>void,
  onPixels:(unit:PsRasterUnit,pixels:RasterPixels)=>void,
  onUnitFailed?:(unit:PsRasterUnit,error:unknown)=>void,
):Promise<void>{
  if(!units.length)return;
  let copy:any,registered=false,baseline:any,failure:unknown,currentUnit=units[0];
  const priorIds=new Set(psItems(host.app.documents).map(d=>d?.id));
  priorIds.add(source.id);
  async function openCopy(){
    if(typeof source.duplicate!=='function')throw new Error('当前 Photoshop 无法建立临时文档副本。');
    checkCancel();
    if(host.app.activeDocument?.id!==source.id)throw new Error('原文档已离开活动状态。');
    const duplicated=await source.duplicate('Ps Bridge · 临时栅格化',false);
    if(!Number.isInteger(duplicated?.id)||priorIds.has(duplicated.id))
      throw new Error('无法确认独立的临时文档。');
    copy=duplicated;
    if(context?.hostControl?.registerAutoCloseDocument){
      await context.hostControl.registerAutoCloseDocument(copy.id);registered=true;
    }
    if(host.app.activeDocument?.id!==copy.id)throw new Error('无法确认临时文档处于活动状态。');
    baseline=copy.activeHistoryState;
  }
  async function closeCopy(){
    if(!copy)return;
    const id=copy.id;
    if(typeof copy.closeWithoutSaving==='function')await copy.closeWithoutSaving();
    else await batch([{_obj:'close',_target:[{_ref:'document',_id:id}],saving:{_enum:'yesNo',_value:'no'},
      _options:{dialogOptions:'dontDisplay'}}]);
    if(psItems(host.app.documents).some(d=>d?.id===id))
      throw new Error('Photoshop 尚未关闭副本文档。');
    copy=undefined;baseline=undefined;
    if(registered&&context?.hostControl?.unregisterAutoCloseDocument)
      await context.hostControl.unregisterAutoCloseDocument(id);
    registered=false;
    if(!context?.isCancelled&&host.app.activeDocument?.id!==source.id)await batch([selectDocument(source.id)]);
  }
  try{
    for(const unit of units){
      checkCancel();currentUnit=unit;
      try{
        let reused=false;
        if(copy&&baseline?.id!=null){
          copy.activeHistoryState=baseline;
          reused=copy.activeHistoryState?.id===baseline.id;
        }
        if(!reused){await closeCopy();await openCopy();}
        const mapped=new Map<number,any>();
        verifyDuplicate(tree,psItems(copy.layers),mapped,!reused);
        if(reused){
          // Photoshop optionally keeps visibility changes outside the history.
          for(const n of rasterTree(tree)){
            const layer=mapped.get(n.layer.id);
            if((layer.visible!==false)!==n.visible)layer.visible=n.visible;
            if(n.layer.opacity!=null&&layer.opacity!==n.layer.opacity)
              throw new Error('临时文档未恢复原始透明度。');
            if(n.layer.blendMode!=null&&layer.blendMode!==n.layer.blendMode)
              throw new Error('临时文档未恢复原始混合模式。');
          }
        }
        if(host.app.activeDocument?.id!==copy.id)throw new Error('无法确认临时文档处于活动状态。');
        onCapture(unit);
        onPixels(unit,await renderInCopy(host,copy,tree,mapped,unit,batch,checkCancel));
      }catch(unitError){
        if(!onUnitFailed||context?.isCancelled||unitError instanceof OperationCancelled)throw unitError;
        onUnitFailed(unit,unitError);
        try{await closeCopy();}catch{}
      }
    }
  }catch(error){
    failure=error;
    if(context?.isCancelled||error instanceof OperationCancelled)throw new OperationCancelled();
    if(error instanceof ConversionError)throw error;
    throw report(currentUnit,'RASTER_RENDER_FAILED',`无法从 Photoshop 临时文档读取透明 PNG。${error instanceof Error?error.message:String(error)}`);
  }finally{
    if(copy&&(!context?.isCancelled||!registered)){
      try{await closeCopy();}
      catch(error){
        if(!registered||!failure)
          throw report(currentUnit,'RASTER_CLEANUP_FAILED',`临时文档未能立即关闭。${error instanceof Error?error.message:String(error)}`);
      }finally{
        if(!context?.isCancelled&&host.app.activeDocument?.id!==source.id)await batch([selectDocument(source.id)]);
      }
    }
  }
}
