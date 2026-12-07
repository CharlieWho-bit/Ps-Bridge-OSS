import test from 'node:test';
import assert from 'node:assert/strict';
import { importPackage } from '../src/jsdesign/adapter';
import { prepareArtboards } from '../src/jsdesign/artboards';
import { decodePackage, encodePackage } from '../src/shared/protocol';
import type { BridgeNode, BridgePackage, SourceProvenance } from '../src/shared/model';
import { node, noiseAsset, pkg } from './fixtures';

const bridgeId = 'same-source-artboard';
const bridgeKey = 'psBridgeId';
const complete: SourceProvenance = {scope:'whole-artboard',completeness:'complete'};
const board = (children: BridgeNode[], sourceProvenance: SourceProvenance | null = complete, overrides: Partial<BridgeNode> = {}): BridgeNode => ({
  ...node({id:'incoming',name:'incoming artboard',type:'frame',width:420,height:280,paths:undefined,children,bridgeId,...overrides}),
  ...(sourceProvenance ? {sourceProvenance} : {}),
});
const layer = (id: string, overrides: Partial<BridgeNode> = {}) => node({id,name:id,...overrides});
const fromPS = (nodes: BridgeNode[], properties: Partial<BridgePackage> = {}): BridgePackage => ({...pkg(nodes),source:'photoshop',...properties});

type HostFault = 'vector-path'|'mask-setter'|'viewport'|'selection'|'placement'|'identity-setter'|'commit';
function makeHost(fault?: HostFault) {
  const tracked: Native[]=[];
  let commits=0;
  class Native {
    name='';
    children: Native[]=[];
    parent?: Native;
    removed=false;
    width=100;
    height=100;
    x=0;
    y=0;
    private transform=[[1,0,0],[0,1,0]];
    private mask=false;
    private data=new Map<string,string>();
    constructor(readonly type: string) {}
    get relativeTransform(){return this.transform;}
    set relativeTransform(value: number[][]){
      if(fault==='placement'&&this.name==='incoming artboard'&&value[0][2]===-150)throw new Error('Host rejected replacement placement');
      this.transform=value;
      this.x=value[0][2];this.y=value[1][2];
    }
    get isMask(){return this.mask;}
    set isMask(value: boolean){
      if(fault==='mask-setter'&&value)throw new Error('Host does not apply this native mask');
      this.mask=value;
    }
    set vectorPaths(value: {data:string}[]){
      if(fault==='vector-path'&&value.some(path=>path.data==='M0 0L10 1L10 10Z'))throw new Error('Host refuses the second vector');
    }
    resize(width:number,height:number){this.width=width;this.height=height;}
    appendChild(child:Native){this.insertChild(this.children.length,child);}
    insertChild(index:number,child:Native){
      if(child.parent)child.parent.children=child.parent.children.filter(sibling=>sibling!==child);
      child.parent=this;this.children.splice(index,0,child);
    }
    remove(){
      this.removed=true;
      for(const child of [...this.children])child.remove();
      if(this.parent)this.parent.children=this.parent.children.filter(sibling=>sibling!==this);
      this.parent=undefined;
    }
    getPluginData(key:string){return this.data.get(key)??'';}
    setPluginData(key:string,value:string){
      this.data.set(key,value);
      if(fault==='identity-setter'&&this.name==='incoming artboard'&&value===bridgeId)throw new Error('Host could not save source identity');
    }
  }
  const page=Object.assign(new Native('PAGE'),{id:'page'});
  const before=new Native('VECTOR'),old=new Native('FRAME'),after=new Native('VECTOR');
  before.name='unrelated earlier sibling';old.name='existing complete artboard';after.name='unrelated later sibling';
  old.relativeTransform=[[1,0,-150],[0,1,75]];
  old.setPluginData(bridgeKey,bridgeId);
  const preserved=new Native('VECTOR');preserved.name='existing original child';old.appendChild(preserved);
  for(const node of [before,old,after])page.appendChild(node);
  let selection=[old];
  Object.defineProperty(page,'selection',{get:()=>selection,set:(nodes:Native[])=>{
    if(fault==='selection'&&nodes.some(node=>node!==old))throw new Error('Selection service failed');
    selection=nodes;
  }});
  const make=(type:string)=>{const made=new Native(type);tracked.push(made);return made;};
  const host={currentPage:page,createFrame:()=>make('FRAME'),createVector:()=>make('VECTOR'),createRectangle:()=>make('RECTANGLE'),
    createImage(bytes:Uint8Array){assert.equal(bytes[0],137);return {hash:'valid rendered PNG'};},
    viewport:{scrollAndZoomIntoView(){if(fault==='viewport')throw new Error('Viewport service failed');}},
    commitUndo(){if(fault==='commit')throw new Error('Undo service failed');commits++;},
  };
  return {host,page,old,before,after,preserved,tracked,commits:()=>commits};
}

const paste = (mock: ReturnType<typeof makeHost>, payload: BridgePackage, wrap=false) =>
  importPackage(mock.host,prepareArtboards(decodePackage(encodePackage(payload)),wrap),undefined,{autoFallback:true,replaceExisting:true});

test('a complete Photoshop artboard replaces its matched jsDesign artboard in place, including intentionally rasterized layers',async()=>{
  const mock=makeHost(),raster=layer('planned visual fallback',{type:'image',paths:undefined,asset:'render'});
  const input=fromPS([board([layer('editable sibling'),raster])],{assets:{render:noiseAsset(2,2)},issues:[
    {severity:'warning',code:'RASTERIZED',nodeId:raster.id,nodeName:raster.name,message:'Source rendered this layer as intended'},
    {severity:'warning',code:'EMPTY_PIXEL_LAYER',nodeId:'empty-placeholder',nodeName:'Empty pixel placeholder',message:'The source layer had no pixels'},
  ]});
  const issues=await paste(mock,input,true);
  const updated=mock.page.children[1];
  assert.deepEqual(mock.page.children,[mock.before,updated,mock.after]);
  assert.notEqual(updated,mock.old);
  assert.deepEqual(updated.relativeTransform,[[1,0,-150],[0,1,75]]);
  assert.deepEqual(updated.children.map(child=>[child.name,child.type]),[['editable sibling','VECTOR'],['planned visual fallback','RECTANGLE']]);
  assert.equal(updated.getPluginData(bridgeKey),bridgeId);
  assert.equal(mock.old.removed,true);
  assert.equal(mock.commits(),1);
  assert.deepEqual(issues.filter(issue=>issue.code==='REPLACED_IN_PLACE').map(issue=>issue.nodeId),[input.nodes[0].id]);
  assert.ok(issues.some(issue=>issue.code==='RASTERIZED'));
  assert.ok(issues.some(issue=>issue.code==='EMPTY_PIXEL_LAYER'));
  assert.ok(!issues.some(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED'));
});

test('old unmarked artboards and artboards made from a selection paste alongside the original',async()=>{
  const wireLegacy=fromPS([board([layer('legacy payload child')],null)]);
  const legacyText=encodePackage(wireLegacy,'legacy');
  assert.match(legacyText,/^RELAY\/1:/);
  const loose=layer('only one selected child',{sourceProvenance:{scope:'selection',completeness:'complete'}});
  const sourceCanvas={id:'ps-artboard:17',name:'same source via a partial selection',left:0,top:0,width:420,height:280,nodeIds:[loose.id],bridgeId,completeness:'complete' as const};
  const picked=fromPS([loose],{sourceCanvases:[sourceCanvas]});
  for(const [payload,wrap] of [[decodePackage(legacyText),true],[picked,true],[picked,false]] as const){
    const mock=makeHost();
    const issues=await paste(mock,payload,wrap);
    const added=mock.page.children.filter(node=>node!==mock.before&&node!==mock.after&&node!==mock.old);
    assert.equal(added.length,1);
    assert.deepEqual(mock.old.children,[mock.preserved]);
    assert.equal(mock.old.removed,false);
    assert.equal(mock.old.getPluginData(bridgeKey),bridgeId);
    assert.equal(added[0].getPluginData(bridgeKey),'');
    assert.ok(issues.some(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED'));
    assert.ok(!issues.some(issue=>issue.code==='REPLACED_IN_PLACE'));
  }
});

test('a first complete paste registers exactly the board that its later revision updates',async()=>{
  const mock=makeHost(),key='first-time-source-artboard';
  const saved=await paste(mock,fromPS([board([layer('first revision')],complete,{bridgeId:key})]));
  assert.ok(!saved.some(issue=>issue.code==='REPLACED_IN_PLACE'));
  const original=mock.page.children.find(child=>child.getPluginData(bridgeKey)===key);
  assert.ok(original);
  original.relativeTransform=[[1,0,130],[0,1,58]];
  const result=await paste(mock,fromPS([board([layer('second revision')],complete,{bridgeId:key})]));
  assert.equal(original.removed,true);
  assert.equal(mock.old.removed,false);
  const newest=mock.page.children.filter(child=>child.getPluginData(bridgeKey)===key);
  assert.equal(newest.length,1);
  assert.deepEqual(newest[0].children.map(child=>child.name),['second revision']);
  assert.deepEqual(newest[0].relativeTransform,[[1,0,130],[0,1,58]]);
  assert.equal(result.filter(issue=>issue.code==='REPLACED_IN_PLACE').length,1);
});

test('a selection or incomplete paste without a matched original pastes cleanly without replacement noise',async()=>{
  const selectedLayer=layer('selected artboard child',{sourceProvenance:{scope:'selection',completeness:'complete'}});
  const sourceCanvas={id:'selection-canvas',name:'Selected canvas',width:420,height:280,left:0,top:0,nodeIds:[selectedLayer.id]};
  const selected=fromPS([selectedLayer],{sourceCanvases:[sourceCanvas]});
  const incomplete=fromPS([board([layer('remaining child')],{...complete,completeness:'partial'},{bridgeId:'not-currently-on-page'})]);
  for(const payload of [selected,incomplete]){
    const mock=makeHost();
    const issues=await paste(mock,payload,true);
    assert.equal(mock.old.removed,false);
    assert.equal(mock.page.children.length,4);
    assert.equal(issues.filter(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED').length,0);
    assert.ok(!issues.some(issue=>issue.code==='REPLACED_IN_PLACE'));
  }
});

test('source omissions or target leaf failures preserve the complete original jsDesign artboard',async()=>{
  const good=layer('working child');
  const omitted=layer('missing source child');
  const mask=layer('mask child',{isMask:true});
  const invalid=layer('uncreated child',{paths:[{d:'M0 0L10 1L10 10Z',winding:'nonzero'}]});
  const cases=[
    {label:'a real omission on source',fault:undefined,children:[good],provenance:{...complete,completeness:'partial'} as SourceProvenance,
      sourceIssues:[{severity:'warning',code:'RASTER_SKIPPED',nodeId:omitted.id,nodeName:omitted.name,message:'Source render failed and the layer was omitted'}] as const,expected:['working child']},
    {label:'a target layer could not be created',fault:'vector-path' as const,children:[good,invalid],provenance:complete,
      sourceIssues:[],expected:['working child']},
    {label:'a native mask setter failed',fault:'mask-setter' as const,children:[good,mask],provenance:complete,
      sourceIssues:[],expected:['working child']},
  ];
  for(const {label,fault,children,provenance,sourceIssues,expected} of cases){
    const mock=makeHost(fault);
    const result=await paste(mock,fromPS([board(children,provenance)],{issues:[...sourceIssues]}));
    const incomplete=mock.page.children.find(child=>child.name==='incoming artboard');
    assert.ok(incomplete,label);
    assert.equal(mock.old.removed,false,label);
    assert.deepEqual(mock.old.children,[mock.preserved],label);
    if(fault!=='mask-setter')assert.deepEqual(incomplete.children.map(child=>child.name),expected,label);
    else assert.ok(incomplete.children.some(child=>child.name===good.name),label);
    assert.equal(incomplete.getPluginData(bridgeKey),'',label);
    assert.ok(result.some(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED'),label);
    assert.ok(!result.some(issue=>issue.code==='REPLACED_IN_PLACE'),label);
    if(fault==='vector-path')assert.ok(result.some(issue=>issue.code==='NODE_CREATE_FAILED'&&issue.nodeId===invalid.id));
    if(fault==='mask-setter')assert.ok(result.some(issue=>issue.code==='MASK_APPLY_FAILED'&&issue.nodeId===mask.id));
  }
});

test('an omitted layer in one source artboard does not prevent another complete artboard from updating',async()=>{
  const mock=makeHost(),secondId='another-source-artboard';
  const second=mock.host.createFrame();
  second.name='existing second board';second.setPluginData(bridgeKey,secondId);mock.page.appendChild(second);
  const updated=board([layer('complete child')]);
  const incomplete=board([layer('remaining child')],{...complete,completeness:'partial'},
    {id:'incomplete',name:'incoming incomplete artboard',bridgeId:secondId});
  const issues=await paste(mock,fromPS([updated,incomplete],{issues:[
    {severity:'warning',code:'RASTER_SKIPPED',nodeId:'omitted',nodeName:'Omitted source layer',message:'The second source artboard could not render this layer'},
  ]}));
  assert.equal(mock.old.removed,true);
  assert.equal(second.removed,false);
  assert.ok(mock.page.children.some(child=>child.name===incomplete.name&&child.getPluginData(bridgeKey)===''));
  assert.deepEqual(issues.filter(issue=>issue.code==='REPLACED_IN_PLACE').map(issue=>issue.nodeId),[updated.id]);
  assert.deepEqual(issues.filter(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED').map(issue=>issue.nodeId),[incomplete.id]);
});

test('native placement or source identity write failure keeps both boards and does not report an update',async()=>{
  for(const fault of ['placement','identity-setter'] as const){
    const mock=makeHost(fault);
    const issues=await paste(mock,fromPS([board([layer('good child')])]));
    assert.equal(mock.old.removed,false,fault);
    assert.deepEqual(mock.old.children,[mock.preserved],fault);
    const added=mock.page.children.find(child=>child.name==='incoming artboard');
    assert.ok(added,fault);
    assert.equal(added.getPluginData(bridgeKey),'',fault);
    assert.ok(issues.some(issue=>issue.code==='REPLACE_IN_PLACE_SKIPPED'),fault);
    assert.ok(!issues.some(issue=>issue.code==='REPLACED_IN_PLACE'),fault);
  }
});

test('a jsDesign viewport, selection or undo failure cannot discard both an original and its replacement',async()=>{
  for(const fault of ['viewport','selection','commit'] as const){
    const mock=makeHost(fault);
    const result=await paste(mock,fromPS([board([layer('fully created child')])])).then(issues=>({issues}),error=>({error}));
    const added=mock.page.children.find(child=>child.name==='incoming artboard');
    assert.ok(!mock.old.removed||added,`${fault} removed both faithful copies`);
    if('issues' in result){
      assert.equal(result.issues.some(issue=>issue.code==='REPLACED_IN_PLACE'),mock.old.removed);
      assert.ok(added,`${fault} reported successful paste without a pasted result`);
    }else assert.equal(mock.old.removed,false,`${fault} failed after destroying the original`);
    assert.ok(mock.page.children.includes(mock.before)&&mock.page.children.includes(mock.after),`${fault} touched unrelated host nodes`);
  }
});
