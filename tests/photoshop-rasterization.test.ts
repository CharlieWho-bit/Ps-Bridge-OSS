import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSelection } from '../src/photoshop/adapter';
import { beginOperation, finishOperation, layoutDiagnostics, operationDiagnostics } from '../src/shared/diagnostics';
import { readAsset } from '../src/shared/pixels';
import { decodePackage, encodePackage, OperationCancelled } from '../src/shared/protocol';

const bounds={left:12,top:23,right:13,bottom:24};
const pixel=new Uint8Array([18,32,51,127]);
interface Layer {
  id:number;name:string;kind:string;opacity:number;visible:boolean;isClippingMask?:boolean;
  d:any;layers?:Layer[];parent?:any;
}
const make=(id:number,name:string,kind='pixel',d:any={},layers?:Layer[]):Layer=>({
  id,name,kind,opacity:100,visible:true,d:{bounds,mode:{_value:layers?'passThrough':'normal'},...d},layers,
});
const text=(id:number,name:string)=>make(id,name,'text',{textKey:{textKey:name}});
const smart=(id:number,name:string)=>make(id,name,'smartObject',{smartObjectMore:{filterFX:[{_obj:'cameraRawFilter'}]}});
const overlay=(mode='normal',opacity=100)=>({_obj:'solidFill',enabled:true,present:true,mode:{_value:mode},opacity:{_unit:'percentUnit',_value:opacity},
  color:{_obj:'RGBColor',red:150,grain:28,blue:192}});
function tree(layers:Layer[]):Layer[]{return layers.flatMap(layer=>[layer,...tree(layer.layers??[])]);}
function makeHost(layers:Layer[],selected:Layer[]){
  let inside=false,duplicates=0,disposals=0,failure:'cancel'|'pixels'|undefined;
  const reads:{documentID:number;visible:string[];options:any}[]=[],closeLog:number[]=[],writes:number[]=[],registrations:number[]=[];
  const doc:any={id:1,title:'无标题文档',width:100,height:100,mode:'RGB',bitsPerChannel:8,activeLayers:selected,layers,activeHistoryState:{id:73}};
  const app:any={documents:[doc],activeDocument:doc};
  function parents(layers:Layer[],parent:any){
    for(const l of layers){l.parent=parent;if(l.layers)parents(l.layers,l);Object.freeze(l);}
  }
  parents(layers,doc);
  let context:any;
  function close(id:number){
    assert.notEqual(id,doc.id);
    const index=app.documents.findIndex((d:any)=>d.id===id);
    if(index!==-1){app.documents.splice(index,1);closeLog.push(id);}
    app.activeDocument=doc;
  }
  doc.duplicate=async(name:string,merged:boolean)=>{
    assert.equal(inside,true);assert.equal(app.activeDocument,doc);assert.equal(name,'Ps Bridge · 临时栅格化');assert.equal(merged,false);
    const id=100+ ++duplicates;
    const collect=(layers:Layer[]):Layer[]=>layers.map(l=>{
      let visible=l.visible;
      return {...l,id:l.id+1000*id,d:structuredClone(l.d),get visible(){return visible;},set visible(value){writes.push(id);visible=value;},
        layers:l.layers?collect(l.layers):undefined};
    });
    const copy={id,width:doc.width,height:doc.height,layers:collect(layers),activeHistoryState:{id:23},closeWithoutSaving(){close(id);}};
    app.documents.push(copy);app.activeDocument=copy;return copy;
  };
  const host:any={app,constants:{LayerKind:{NORMAL:'pixel',SMARTOBJECT:'smartObject'}},
    core:{async executeAsModal(fn:any){
      assert.equal(inside,false);inside=true;const autoClose=new Set<number>();
      context={isCancelled:false,hostControl:{
        registerAutoCloseDocument(id:number){registrations.push(id);autoClose.add(id);},
        unregisterAutoCloseDocument(id:number){autoClose.delete(id);},
      }};
      try{return await fn(context);}catch(error){throw new Error(String(error));}
      finally{for(const id of autoClose)close(id);inside=false;}
    }},
    action:{async batchPlay(actions:any[]){
      return actions.map(a=>{
        const id=a._target[0]._id,current=app.activeDocument;
        if(a._obj==='get')return tree(current.layers).find(l=>l.id===id)?.d??{};
        if(a._obj==='select'&&a._target[0]._ref==='document'){app.activeDocument=app.documents.find((d:any)=>d.id===id);return {};}
        if(a._obj==='editArtboardEvent'){
          assert.notEqual(current,doc);const board=tree(current.layers).find(l=>l.id===id)!;
          writes.push(current.id);board.d.artboard.artboardBackgroundType=a.artboard.artboardBackgroundType;return {};
        }
        assert.fail(`Unexpected source action ${a._obj}`);
      });
    }},
    imaging:{async getPixels(options:any){
      const current=app.activeDocument;
      assert.equal(options.documentID,current.id);
      if(current===doc)assert.ok(options.layerID);
      else assert.equal(options.layerID,undefined);
      assert.equal(options.applyAlpha,false);
      const visible=(layers:Layer[]):string[]=>layers.filter(l=>l.visible).flatMap(l=>[l.name,...visible(l.layers??[])]);
      reads.push({documentID:current.id,visible:visible(current.layers),options});
      if(failure==='cancel')context.isCancelled=true;
      if(failure)throw new Error('host imaging read failed');
      const region=options.sourceBounds??bounds;
      const {left,top}=region;
      return {sourceBounds:{left,top,right:left+1,bottom:top+1},imageData:{
        width:1,height:1,components:4,componentSize:8,getData:async()=>pixel,dispose(){disposals++;},
      }};
    }},
  };
  return {host,doc,app,inside:()=>inside,reads,closeLog,writes,registrations,disposals:()=>disposals,
    duplicates:()=>duplicates,fail:(when:typeof failure)=>{failure=when;}};
}

test('PS raster export keeps native shape and text and reuses a disposable document for independent PNGs',async()=>{
  const shape=make(1,'形状','solidFill',{hasVectorMask:true,adjustment:[{_obj:'solidColorLayer',color:{red:1,green:2,blue:3}}],
    pathContents:{pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{closedSubpath:true,points:[[12,23],[13,23],[13,24],[12,24]].map(([horizontal,vertical])=>({anchor:{horizontal,vertical}}))}]}]}});
  const linked=smart(2,'智能对象'),title=text(3,'标题');
  linked.d.layerEffects={dropShadow:{enabled:true,mode:{_value:'multiply'},color:{red:0,green:0,blue:0}}};
  linked.d.channelRestrictions=['red','grain','blue'].map(_value=>({_enum:'channel',_value}));
  const masked=make(4,'像素蒙版','pixel',{hasUserMask:true}),vectorMasked=make(5,'矢量蒙版','pixel',{hasVectorMask:true});
  const layers=[shape,linked,title,masked,vectorMasked];
  const f=makeHost(layers,[linked,shape,title,vectorMasked,masked]);
  const p=await exportSelection(f.host,undefined,undefined,undefined,()=>{assert.fail('These raster types need no confirmation');});
  assert.deepEqual(p.nodes.map(n=>[n.id,n.type]),[['5','image'],['4','image'],['3','text'],['2','image'],['1','vector']]);
  assert.deepEqual(p.issues.filter(i=>i.code==='RASTERIZED').map(i=>i.nodeName),['智能对象','像素蒙版','矢量蒙版']);
  assert.deepEqual(f.reads.map(r=>r.visible),[['智能对象'],['像素蒙版'],['矢量蒙版']]);
  assert.equal(f.duplicates(),1);assert.equal(f.disposals(),3);
  assert.deepEqual(f.registrations,[101]);assert.deepEqual(f.closeLog,[101]);
  assert.strictEqual(f.app.activeDocument,f.doc);assert.deepEqual(f.doc.activeLayers,[linked,shape,title,vectorMasked,masked]);
  assert.ok(f.writes.every(id=>id===101));
  for(const n of p.nodes.filter(n=>n.type==='image')){
    assert.deepEqual(n.transform,[1,0,0,1,12,23]);assert.deepEqual(readAsset(p.assets[n.asset!]),pixel);
  }
});

test('selecting a clipping member requests the whole shared stack once and keeps outside siblings editable',async()=>{
  const top=text(1,'独立文字');
  const adjustment=make(2,'色阶','levels',{adjustment:[{_obj:'levels'}]});adjustment.isClippingMask=true;
  const texture=smart(3,'纹理');texture.d.group=true;
  const base=text(4,'文字底板'),outside=text(5,'独立底层');
  const f=makeHost([top,adjustment,texture,base,outside],[adjustment,top,outside]);
  let confirms=0;
  const p=await exportSelection(f.host,undefined,undefined,undefined,async issues=>{
    confirms++;assert.equal(f.inside(),false);assert.equal(f.duplicates(),0);assert.equal(issues.length,1);
    assert.match(issues[0].message,/纹理.*文字底板/);assert.doesNotMatch(issues[0].message,/独立/);return true;
  });
  assert.equal(confirms,1);
  assert.deepEqual(p.nodes.map(n=>[n.name,n.type]),[['独立底层','text'],['文字底板','image'],['独立文字','text']]);
  assert.deepEqual(f.reads[0].visible,['色阶','纹理','文字底板']);
  assert.equal(JSON.parse(layoutDiagnostics()).entries.filter((entry:any)=>entry.type==='text').length,2);
});

test('PS restores selection before previewing confirmation after a vector-mask path fallback',async()=>{
  const shape=make(1,'原生形状','solidFill',{hasVectorMask:true,adjustment:[{_obj:'solidColorLayer',color:{red:1,green:2,blue:3}}]});
  const masked=text(2,'确认范围内的文字');masked.d.hasUserMask=true;
  const selected=[masked,shape],f=makeHost([shape,masked],selected);
  const history=f.doc.activeHistoryState,normalBatch=f.host.action.batchPlay,layerSelects:number[]=[];
  const pathContents={pathComponents:[{shapeOperation:{_value:'add'},subpathListKey:[{
    points:[[12,23],[13,23],[13,24]].map(([horizontal,vertical])=>({anchor:{horizontal,vertical}})),
  }]}]};
  f.host.action.batchPlay=async(actions:any[])=>{
    const responses=[];
    for(const action of actions){
      if(action._obj==='get'&&action._target.some((target:any)=>target._ref==='path')){
        if(action._target.some((target:any)=>target._ref==='layer'))responses.push({});
        else{assert.deepEqual(f.doc.activeLayers,[shape]);responses.push({pathContents});}
      }else if(action._obj==='select'&&action._target[0]._ref==='layer'){
        const id=action._target[0]._id,layer=id===shape.id?shape:masked;
        layerSelects.push(id);
        f.doc.activeLayers=action.selectionModifier?[...f.doc.activeLayers,layer]:[layer];
        responses.push({});
      }else responses.push(...await normalBatch([action]));
    }
    return responses;
  };
  await assert.rejects(exportSelection(f.host,undefined,undefined,undefined,async()=>{
    assert.equal(f.inside(),false);
    assert.strictEqual(f.app.activeDocument,f.doc);
    assert.deepEqual(f.doc.activeLayers,selected);
    assert.strictEqual(f.doc.activeHistoryState,history);
    return false;
  }),OperationCancelled);
  assert.deepEqual(layerSelects,[shape.id,masked.id,shape.id]);
  assert.equal(f.duplicates(),0);
});

test('PS export reports independent native blockers before asking for confirmation or reading any image',async()=>{
  const warped=text(1,'变形文字');
  warped.d.textKey.warp={warpStyle:{_value:'warpArc'}};
  const vertical=text(2,'竖排文字');
  vertical.d.textKey.orientation={_value:'vertical'};
  const masked=text(3,'确认范围内的文字');
  masked.d.hasUserMask=true;
  const ordinary=make(4,'普通像素');
  const objects=Array.from({length:9},(_,i)=>smart(5+i,`智能对象 ${i+1}`));
  const layers=[ordinary,warped,masked,...objects,vertical],f=makeHost(layers,layers);
  const progress:string[]=[];
  beginOperation('photoshop','copy');
  await assert.rejects(exportSelection(f.host,message=>progress.push(message),undefined,undefined,async()=>{
    assert.fail('A blocked selection must not request rasterization approval');
  }),(error:any)=>{
    assert.deepEqual(error.issues?.map((entry:any)=>[entry.code,entry.nodeName]).sort(),[
      ['VERTICAL_TEXT','竖排文字'],['WARP_TEXT','变形文字'],
    ]);
    return true;
  });
  assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);
  assert.ok(progress.every(message=>!message.includes('PNG')));
  finishOperation('blocked');
  const stages=JSON.parse(operationDiagnostics()).phases.host.stages;
  assert.deepEqual(stages.find((entry:any)=>entry.stage==='host:export-preflight')?.detail,
    {nodes:13,errors:2,images:11,requests:1});
  assert.ok(stages.every((entry:any)=>entry.stage!=='host:image'));
});

test('PS export distinguishes unsupported vector booleans from unreadable paths during native preflight',async()=>{
  const points=[[12,23],[13,23],[13,24]].map(([horizontal,vertical])=>({anchor:{horizontal,vertical}}));
  const component=(operation:string)=>({shapeOperation:{_value:operation},subpathListKey:[{points}]});
  for(const pathSource of ['inline','targeted','unreadable'] as const){
    const shape=make(1,'原生形状','solidFill',{hasVectorMask:true,adjustment:[{_obj:'solidColorLayer',color:{red:1,green:2,blue:3}}]});
    if(pathSource==='inline')shape.d.pathComponents=[component('xor'),component('add')];
    const warped=text(2,'变形文字');warped.d.textKey.warp={warpStyle:{_value:'warpArc'}};
    const masked=text(3,'确认范围内的文字');masked.d.hasUserMask=true;
    const layers=[shape,warped,masked],f=makeHost(layers,layers);
    const normalBatch=f.host.action.batchPlay;
    f.host.action.batchPlay=async(actions:any[])=>{
      const responses=[];
      for(const action of actions){
        if(action._obj==='get'&&action._target.some((target:any)=>target._ref==='path')){
          responses.push(pathSource==='targeted'?{pathComponents:[component('intersect')]}:{});
        }else if(action._obj==='select'&&action._target[0]._ref==='layer'){
          const layer=layers.find(item=>item.id===action._target[0]._id);
          f.doc.activeLayers=action.selectionModifier?[...f.doc.activeLayers,layer]:[layer];
          responses.push({});
        }else responses.push(...await normalBatch([action]));
      }
      return responses;
    };
    await assert.rejects(exportSelection(f.host,undefined,undefined,undefined,async()=>{
      assert.fail('A vector conversion error must block the confirmation');
    }),(error:any)=>{
      assert.deepEqual(error.issues?.map((entry:any)=>entry.code).sort(),
        [pathSource==='unreadable'?'PATH_READ_FAILED':'PATH_BOOLEAN','WARP_TEXT']);
      return true;
    });
    assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);
    assert.deepEqual(f.doc.activeLayers,layers);
  }
});

test('PS export checks the jsDesign text restrictions before rendering automatically approved images',async()=>{
  const title=text(1,'带两种装饰的文字');
  title.d.textKey.textStyleRange=[{from:0,to:title.name.length,textStyle:{underline:true,strikethrough:true}}];
  const object=smart(2,'智能对象'),f=makeHost([title,object],[title,object]);
  await assert.rejects(exportSelection(f.host),
    (error:any)=>error.issues?.some((entry:any)=>entry.code==='TEXT_DECORATION'&&entry.nodeId==='1'));
  assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);
});

test('PS export preflights native siblings again after confirmation before capturing pixels',async()=>{
  const title=text(1,'独立文字'),mask=text(2,'蒙版文字');
  mask.d.hasUserMask=true;
  const f=makeHost([title,mask],[title,mask]);
  let approvals=0;
  await assert.rejects(exportSelection(f.host,undefined,undefined,undefined,async()=>{
    approvals++;
    title.d.textKey.warp={warpStyle:{_value:'warpArc'}};
    return true;
  }),(error:any)=>error.issues?.some((entry:any)=>entry.code==='WARP_TEXT'&&entry.nodeId==='1'));
  assert.equal(approvals,1);
  assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);
});

test('gradient-map and photo-filter descriptors are adjustment layers even though they contain gradient and color fields',async()=>{
  const above=text(1,'上方文字');
  const gradient=make(2,'渐变映射','gradientMap',{adjustment:[{_obj:'gradientMapClass',gradient:{}}]});
  const photo=make(3,'照片滤镜','photoFilter',{adjustment:[{_obj:'photoFilter',color:{red:1}}]});
  const foreground=make(4,'前景'),background=make(5,'背景');
  const f=makeHost([above,gradient,photo,foreground,background],[above,gradient,photo,foreground,background]);
  const p=await exportSelection(f.host,undefined,undefined,undefined,()=>{assert.fail('All affected pixel content is already selected');});
  assert.deepEqual(p.nodes.map(n=>[n.name,n.type]),[['渐变映射','image'],['上方文字','text']]);
  assert.deepEqual(f.reads[0].visible,['渐变映射','照片滤镜','前景','背景']);
});

test('an un-clipped adjustment stops at a normal group and extends through a Pass Through group',async()=>{
  for(const mode of ['normal','passThrough']){
    const curves=make(2,'曲线','curves',{layerKind:2}),inside=make(3,'组内像素'),outside=text(4,'组外文字');
    const group=make(1,'组','group',{mode:{_value:mode}},[curves,inside]),f=makeHost([group,outside],[curves]);
    const prompts:string[]=[];
    const p=await exportSelection(f.host,undefined,undefined,undefined,async issues=>{prompts.push(...issues.map(i=>i.message));return true;});
    assert.equal(prompts.length,1);assert.match(prompts[0],/组内像素/);
    assert.equal(prompts[0].includes('组外文字'),mode==='passThrough');
    assert.deepEqual(f.reads[0].visible,mode==='passThrough'?['组','曲线','组内像素','组外文字']:['组','曲线','组内像素']);
    assert.equal(p.nodes.length,1);assert.equal(p.nodes[0].type,'image');
  }
});

test('Pass Through adjustment refuses to consume an independent layer above an escaping adjustment',async()=>{
  const above=text(2,'上方文字'),curves=make(3,'曲线','curves',{layerKind:2}),inside=make(4,'组内像素'),outside=make(5,'组外像素');
  const group=make(1,'组','group',{},[above,curves,inside]),f=makeHost([group,outside],[curves]);
  await assert.rejects(exportSelection(f.host),(e:any)=>e.issues?.some((i:any)=>i.code==='RASTER_SCOPE_UNSAFE'&&/穿透组.*上方/.test(i.message)));
  assert.equal(f.duplicates(),0);
});

test('a styled ancestor joins the raster scope once to avoid duplicating its effects',async()=>{
  const object=smart(2,'智能对象'),sibling=text(3,'组内文字');
  const group=make(1,'样式组','group',{layerEffects:{dropShadow:{enabled:true,mode:{_value:'normal'}}}},[object,sibling]);
  const f=makeHost([group],[group]);
  const p=await exportSelection(f.host,undefined,undefined,undefined,async issues=>{
    assert.equal(issues.length,1);assert.match(issues[0].message,/上级组的图层样式.*组内文字/);return true;
  });
  assert.deepEqual(p.nodes.map(n=>[n.name,n.type,n.effects]),[['样式组','image',undefined]]);
  assert.deepEqual(f.reads[0].visible,['样式组','智能对象','组内文字']);
});

test('a raster with styled blending against an omitted backdrop explicitly blocks',async()=>{
  const object=smart(1,'彩色阴影'),sibling=make(2,'底图');
  object.d.layerEffects={dropShadow:{enabled:true,mode:{_value:'multiply'},color:{red:20,green:0,blue:0}}};
  const f=makeHost([object,sibling],[object,sibling]);
  await assert.rejects(exportSelection(f.host),(e:any)=>e.issues?.some((i:any)=>i.code==='RASTER_SCOPE_UNSAFE'&&/图层样式的混合/.test(i.message)));
  assert.equal(f.duplicates(),0);
});

test('color overlays and special glyphs are planned with existing lossy scopes before one confirmation',async()=>{
  const ordinary=text(1,'普通文字');
  ordinary.d.textKey.textStyleRange=[
    {from:0,to:ordinary.name.length,textStyle:{fontStyleName:'Bold',syntheticBold:{_value:false},verticalScale:{_value:100},baselineShift:{_value:0}}},
    {from:ordinary.name.length,to:ordinary.name.length+1,textStyle:{syntheticItalic:true,verticalScale:120}},
  ];
  const special=text(2,'特殊字符');
  special.d.textKey.textStyleRange=[{from:0,to:1,textStyle:{verticalScale:104.99999523162842}},
    {from:1,to:special.name.length,textStyle:{syntheticBold:true,syntheticItalic:true,baselineShift:{_unit:'pointsUnit',_value:3}}}];
  const red=make(3,'普通像素叠加','pixel',{layerKind:1,layerEffects:{solidFill:overlay()}});
  const colored=make(4,'颜色模式叠加','pixel',{layerKind:1,layerEffects:{solidFill:overlay('color')}});
  const copiedText=text(5,'两重半透明叠加');
  copiedText.d.layerEffects={solidFillMulti:[overlay(),{...overlay(),present:false},overlay('normal',48)]};
  const maskedText=text(6,'带蒙版文字');maskedText.d.hasUserMask=true;
  const hidden=make(7,'已关闭的效果','pixel',{layerFXVisible:false,layerEffects:{solidFillMulti:[overlay(),overlay('color')]}});
  const backdrop=make(8,'背景像素');
  const layers=[ordinary,special,red,colored,copiedText,maskedText,hidden,backdrop];
  const f=makeHost(layers,layers);
  let confirmations=0;
  const p=await exportSelection(f.host,undefined,undefined,undefined,async issues=>{
    confirmations++;assert.equal(f.inside(),false);assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);
    assert.deepEqual(issues.map(i=>i.nodeName),['特殊字符','两重半透明叠加','带蒙版文字']);
    for(const trait of ['伪粗体','伪斜体','基线偏移','字符缩放'])assert.ok(issues[0].message.includes(trait),trait);
    assert.match(issues[1].message,/颜色叠加/);
    return true;
  });
  assert.equal(confirmations,1);assert.equal(f.duplicates(),1);
  assert.deepEqual(p.nodes.map(n=>[n.name,n.type]),[...layers].reverse().map(n=>[n.name,n===ordinary?'text':'image']));
  assert.equal(p.nodes.find(n=>n.name===ordinary.name)?.text?.runs[0].style.style,'Bold');
  assert.deepEqual(f.reads.filter(r=>r.documentID!==1).map(r=>r.visible),[[special.name],[red.name],[colored.name],[copiedText.name],[maskedText.name]]);
  assert.equal(p.issues.filter(i=>i.code==='RASTERIZED').length,5);
  assert.deepEqual(p.issues.filter(i=>i.severity==='error'),[]);
  assert.strictEqual(f.app.activeDocument,f.doc);
  assert.deepEqual(f.doc.activeLayers,layers);
});

test('single pixel overlays composite against their own content while backdrop-dependent group styles are refused',async()=>{
  for(const mode of ['color','multiply']){
    const background=make(3,'底图'),styled=make(2,'像素颜色叠加','pixel',{layerKind:1,
      fillOpacity:{_unit:'percentUnit',_value:100},layerEffects:{solidFillMulti:[{...overlay(mode),enabled:false},overlay(mode)]}});
    const f=makeHost([styled,background],[styled,background]);
    const p=await exportSelection(f.host,undefined,undefined,undefined,()=>{assert.fail('A standalone styled pixel layer needs no confirmation');});
    assert.deepEqual(p.nodes.map(n=>n.name),[background.name,styled.name]);
    const node=p.nodes[1];
    assert.deepEqual(readAsset(p.assets[node.asset!]),pixel);
    assert.deepEqual(f.reads.find(r=>r.documentID!==1)?.visible,[styled.name]);
    assert.ok(p.issues.some(i=>i.code==='RASTERIZED'&&i.nodeName===styled.name&&/颜色叠加/.test(i.message)));

    const group=make(1,'组颜色叠加','group',{layerEffects:{solidFill:overlay(mode)}},[make(9,'组内像素')]);
    const g=makeHost([group,make(10,'组下底图')],[group]);
    await assert.rejects(exportSelection(g.host,undefined,undefined,undefined,()=>{assert.fail('Unsafe backdrop dependency must stop before confirmation');}),
      (e:any)=>e.issues?.some((i:any)=>i.nodeName===group.name&&i.code==='RASTER_SCOPE_UNSAFE'));
    assert.equal(g.duplicates(),0);
  }
});

test('declining the new overlay and glyph fallback leaves all work on the original selection untouched',async()=>{
  const special=text(1,'改变过基线');
  special.d.textKey.textStyleRange=[{from:0,to:special.name.length,textStyle:{baselineShift:{_value:1}}}];
  const overlayImage=make(2,'带透明颜色效果','pixel',{layerEffects:{solidFill:overlay('normal',60)}});
  const overlayGroup=make(4,'图层组颜色效果','group',{layerEffects:{solidFill:overlay()}},[text(3,'组内标题')]);
  const layers=[special,overlayImage,overlayGroup],f=makeHost(layers,layers);
  await assert.rejects(exportSelection(f.host,undefined,undefined,undefined,async issues=>{
    assert.deepEqual(issues.map(i=>i.nodeName),[special.name,overlayGroup.name]);
    assert.match(issues[1].message,/失去图层结构.*编辑能力/);
    return false;
  }),OperationCancelled);
  assert.equal(f.duplicates(),0);assert.deepEqual(f.reads,[]);assert.deepEqual(f.writes,[]);assert.deepEqual(f.doc.activeLayers,layers);
});

test('declining confirmation or changing document history leaves the original document untouched',async()=>{
  const layer=text(1,'蒙版文字');layer.d.hasUserMask=true;
  const f=makeHost([layer],[layer]);
  const copy=(confirm:()=>Promise<boolean>)=>exportSelection(f.host,undefined,undefined,undefined,confirm);
  await assert.rejects(copy(async()=>false),OperationCancelled);
  await assert.rejects(copy(async()=>{f.doc.activeHistoryState={id:74};return true;}),/确认期间已变化/);
  assert.equal(f.duplicates(),0);assert.deepEqual(f.writes,[]);assert.strictEqual(f.app.activeDocument,f.doc);
});

test('PS temporary documents close unsaved after pixel failures and Photoshop native cancellation',async()=>{
  for(const mode of ['pixels','cancel'] as const){
    const object=smart(1,'智能对象'),f=makeHost([object],[object]);
    f.fail(mode);
    await assert.rejects(exportSelection(f.host),(e:any)=>mode==='cancel'?e instanceof OperationCancelled:e.issues?.[0]?.code==='RASTER_RENDER_FAILED');
    assert.deepEqual(f.closeLog,[101]);assert.deepEqual(f.registrations,[101]);assert.deepEqual(f.app.documents,[f.doc]);
    assert.strictEqual(f.app.activeDocument,f.doc);assert.deepEqual(f.doc.activeLayers,[object]);
  }
});

test('PS raster inside an artboard preserves its original frame and confers no background on the PNG',async()=>{
  const paint=smart(2,'智能对象');
  const empty=make(5,'没有内容的像素图层','pixel',{bounds:{left:0,top:0,right:0,bottom:0}});
  const board=make(1,'画板','group',{mode:{_value:'normal'},artboard:{artboardRect:{left:10,top:20,right:30,bottom:40},
    artboardBackgroundType:4,color:{red:200,green:201,blue:202}}},[paint,empty]);
  const excluded=make(3,'独立画板','group',{artboard:{artboardRect:{left:40,top:20,right:60,bottom:40},artboardBackgroundType:2}},[smart(4,'另一个智能对象')]);
  const f=makeHost([board,excluded],[board]);
  const getPixels=f.host.imaging.getPixels;
  f.host.imaging.getPixels=(options:any)=>{
    if(options.layerID===empty.id)throw new Error('Invalid empty image region');
    return getPixels(options);
  };
  const result=decodePackage(encodePackage(await exportSelection(f.host)));
  assert.deepEqual(result.nodes[0].transform,[1,0,0,1,10,20]);
  assert.equal(result.nodes[0].fills.length,1);
  assert.deepEqual(result.nodes[0].sourceProvenance,{scope:'whole-artboard',completeness:'complete'});
  assert.equal(result.nodes[0].bridgeId,'ps:1:1');
  assert.deepEqual(result.nodes[0].children.map(child=>child.id),[String(paint.id)]);
  assert.deepEqual(result.nodes[0].children[0].transform,[1,0,0,1,2,3]);
  assert.ok(result.issues.some(issue=>issue.code==='RASTERIZED'&&issue.nodeId===String(paint.id)));
  assert.ok(result.issues.some(issue=>issue.code==='EMPTY_PIXEL_LAYER'&&issue.nodeId===String(empty.id)));
  assert.deepEqual(f.reads[0].visible,['画板','智能对象']);
  assert.equal(board.d.artboard.artboardBackgroundType,4);
  assert.equal(excluded.d.artboard.artboardBackgroundType,2);
});

test('PS records a genuine omission only on its artboard and gives descendant-only selections a separate scope',async()=>{
  const broken=smart(2,'无法读取的智能对象'),survivor=text(3,'仍然可用的文字'),other=text(5,'其他画板文字');
  const metadata=(left:number)=>({mode:{_value:'normal'},artboard:{artboardRect:{left,top:20,right:left+20,bottom:40},artboardBackgroundType:3}});
  const first=make(1,'不完整画板','group',metadata(10),[broken,survivor]);
  const second=make(4,'完整画板','group',metadata(40),[other]);
  const f=makeHost([first,second],[first,second]);
  f.fail('pixels');
  const result=decodePackage(encodePackage(await exportSelection(f.host,undefined,undefined,undefined,undefined,true)));
  const roots=new Map(result.nodes.map(node=>[node.id,node]));
  assert.deepEqual(roots.get('1')?.sourceProvenance,{scope:'whole-artboard',completeness:'partial'});
  assert.deepEqual(roots.get('1')?.children.map(child=>child.id),['3']);
  assert.deepEqual(roots.get('4')?.sourceProvenance,{scope:'whole-artboard',completeness:'complete'});
  assert.ok(result.issues.some(issue=>issue.code==='RASTER_SKIPPED'&&issue.nodeId==='2'));
  f.doc.activeLayers=[survivor];
  const selection=decodePackage(encodePackage(await exportSelection(f.host,undefined,undefined,undefined,undefined,true)));
  assert.deepEqual(selection.nodes[0].sourceProvenance,{scope:'selection',completeness:'complete'});
  assert.equal(selection.sourceCanvases?.[0].bridgeId,'ps:1:1');
});

test('a truncated raster inside a native artboard retains partial coverage across the clipboard',async()=>{
  const paint=make(2,'跨坐标原点的智能对象','smartObject',{bounds:{left:-10,top:10,right:10,bottom:20}});
  const board=make(1,'左侧画板','group',{artboard:{artboardRect:{left:-20,top:0,right:20,bottom:40},artboardBackgroundType:3}},[paint]);
  const f=makeHost([board],[board]);
  const result=decodePackage(encodePackage(await exportSelection(f.host)));
  assert.deepEqual(result.nodes[0].sourceProvenance,{scope:'whole-artboard',completeness:'partial'});
  assert.equal(result.nodes[0].bridgeId,'ps:1:1');
  assert.ok(result.nodes[0].children[0].asset);
  assert.ok(result.issues.some(issue=>issue.code==='RASTER_CAPTURE_TRUNCATED'&&issue.nodeId===String(paint.id)));
  assert.deepEqual(f.reads[0].options.sourceBounds,{left:0,top:10,right:10,bottom:20});
});
