import test from 'node:test';
import assert from 'node:assert/strict';
import { importPackage } from '../src/jsdesign/adapter';
import { beginOperation, finishOperation, operationReport } from '../src/shared/diagnostics';
import { inverse, multiply, normalizePath, toSubpaths } from '../src/shared/geometry';
import { countNodes, IDENTITY, type BridgeNode, type Matrix, type Stroke, type VectorPath } from '../src/shared/model';
import { decodePackage, encodePackage } from '../src/shared/protocol';
import { node, noiseAsset, pkg, style } from './fixtures';

const minimum = .01;
const toHost = (m: Matrix) => [[m[0],m[2],m[4]],[m[1],m[3],m[5]]];
const toMatrix = (m: number[][]): Matrix => [m[0][0],m[1][0],m[0][1],m[1][1],m[0][2],m[1][2]];
const translate = (x: number,y: number): Matrix => [1,0,0,1,x,y];
type HostPath = {data:string;windingRule:'NONZERO'|'EVENODD'};
const toPaths = (paths: HostPath[]): VectorPath[] => paths.map(path=>({d:path.data,winding:path.windingRule==='EVENODD'?'evenodd':'nonzero'}));

function makeHost(rebaselinePaths: boolean, resizeFailure?: {width:number;height:number;error:Error}) {
  const created: NativeNode[]=[];
  const resizes: {node:NativeNode;width:number;height:number}[]=[];
  const images: Uint8Array[]=[];
  let commits=0, viewportChanges=0;
  class NativeNode {
    name='';
    width=100;
    height=100;
    relativeTransform=toHost(IDENTITY);
    children: NativeNode[]=[];
    selection: NativeNode[]=[];
    parent?: NativeNode;
    removed=false;
    characters='';
    textAutoResize='NONE';
    fills: unknown[]=[];
    strokeWeight?:number;
    dashPattern?:number[];
    strokeCap?:string;
    opacity?:number;
    clipsContent?:boolean;
    private paths: HostPath[]=[];
    constructor(readonly type: string) {}
    get absoluteTransform(): number[][] {
      return toHost(multiply(this.parent?toMatrix(this.parent.absoluteTransform):IDENTITY,toMatrix(this.relativeTransform)));
    }
    get vectorPaths() {return this.paths;}
    set vectorPaths(value: HostPath[]) {
      const points=toSubpaths(toPaths(value)).flatMap(c=>c.points.map(p=>p.anchor));
      const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
      const x=Math.min(...xs),y=Math.min(...ys);
      this.width=Math.max(minimum,Math.max(...xs)-x);
      this.height=Math.max(minimum,Math.max(...ys)-y);
      // Model both native vector APIs: some builds rebase paths to their own
      // origin and expose that movement through relativeTransform.
      if(rebaselinePaths){
        this.relativeTransform=toHost(multiply(toMatrix(this.relativeTransform),translate(x,y)));
        this.paths=value.map(path=>({...path,data:normalizePath(path.data,translate(-x,-y))}));
      }else this.paths=value;
    }
    resize(width: number,height: number) {
      resizes.push({node:this,width,height});
      if(width<minimum)throw new Error(`in resize: Expected width >=0.01 but got ${width}`);
      if(height<minimum)throw new Error(`in resize: Expected height >=0.01 but got ${height}`);
      if(resizeFailure?.width===width&&resizeFailure.height===height)throw resizeFailure.error;
      if(this.type==='VECTOR'){
        const stretch: Matrix=[width/this.width,0,0,height/this.height,0,0];
        this.paths=this.paths.map(path=>({...path,data:normalizePath(path.data,stretch)}));
      }
      this.width=width;this.height=height;
      if(this.type==='TEXT')this.textAutoResize='NONE';
    }
    appendChild(child: NativeNode) {
      if(child.parent)child.parent.children=child.parent.children.filter(node=>node!==child);
      this.children.push(child);child.parent=this;
    }
    remove() {
      this.removed=true;
      for(const child of [...this.children])child.remove();
      this.parent!.children=this.parent!.children.filter(node=>node!==this);
      this.parent=undefined;
    }
    setRangeFontName() {}
    setRangeFontSize() {}
    setRangeFills() {}
    setRangeLetterSpacing() {}
    setRangeLineHeight() {}
    setRangeTextDecoration() {}
  }
  const make=(type:string)=>{const node=new NativeNode(type);created.push(node);return node;};
  const page=new NativeNode('PAGE');
  const existing=new NativeNode('VECTOR');existing.name='existing design';
  page.appendChild(existing);page.selection=[existing];
  const host={
    currentPage:page,viewport:{scrollAndZoomIntoView(){viewportChanges++;}},commitUndo(){commits++;},
    createFrame:()=>make('FRAME'),createVector:()=>make('VECTOR'),createText:()=>make('TEXT'),createRectangle:()=>make('RECTANGLE'),
    createImage(bytes:Uint8Array){images.push(bytes);return {hash:'fake PNG asset'};},
    listAvailableFontsAsync:async()=>[{family:'Example Sans',style:'Regular'}],loadFontAsync:async()=>{},
    group(children:NativeNode[],parent:NativeNode){
      const absolute=children.map(child=>toMatrix(child.absoluteTransform));
      const group=make('GROUP');parent.appendChild(group);
      const origin=translate(absolute[0][4],absolute[0][5]);
      group.relativeTransform=toHost(multiply(inverse(toMatrix(parent.absoluteTransform)),origin));
      children.forEach((child,i)=>{group.appendChild(child);child.relativeTransform=toHost(multiply(inverse(origin),absolute[i]));});
      return group;
    },
  };
  return {host,page,existing,created,resizes,images,commits:()=>commits,viewportChanges:()=>viewportChanges};
}

const ink: Stroke={paint:{type:'solid',color:{r:.8,g:.2,b:.1,a:1}},width:2,align:'center',cap:'round',join:'round',dash:[3,2]};
const line=(id:string,width:number,height:number,d:string)=>node({id,name:id,width,height,fills:[],stroke:ink,paths:[{d,winding:'nonzero'}]});
const textNode=(id:string,width:number,height:number,layout:'fixed'|'auto-width'|'auto-height')=>node({
  id,name:id,type:'text',width,height,paths:undefined,text:{characters:'Edit me',mode:layout==='auto-width'?'point':'box',layout,align:'left',runs:[{from:0,to:7,style:style()}]},
});

test('jsDesign imports a mixed 38-node package and retains thin vector geometry under native resize limits',async()=>{
  const vertical=line('vertical stroke',.001,24,'M2 3C2 9 2 21 2 27');
  const horizontal=line('horizontal stroke',25,.001,'M4 8L29 8');
  const thin=node({id:'thin',name:'thin filled vector',width:.006,height:8,paths:[{d:'M6 2L6.006 2L6.006 10L6 10Z',winding:'evenodd'}]});
  const boundary=node({id:'boundary',name:'at native limit',width:.01,height:9,paths:[{d:'M0 0L.01 0L.01 9L0 9Z',winding:'nonzero'}]});
  const group=node({id:'group',name:'thin group',type:'group',width:.003,height:.009,paths:undefined,fills:[],transform:[0,1,-1,0,200,300],children:[vertical,horizontal]});
  const frameChild=line('clipped hairline',.001,18,'M0 0L0 18');
  const frame=node({id:'frame',name:'thin clipping frame',type:'frame',width:.01,height:.004,paths:undefined,clipsContent:true,children:[frameChild]});
  const empty=node({id:'empty',name:'empty thin group',type:'group',width:.001,height:.009,paths:undefined,fills:[]});
  const bitmap=node({id:'image',name:'thin image',type:'image',asset:'sample',width:.005,height:8,paths:undefined});
  const boxed=textNode('narrow fixed text',.007,15,'fixed');
  const tall=textNode('short auto-height text',15,.003,'auto-height');
  const point=textNode('point text with placeholder dimensions',.006,.004,'auto-width');
  const mixed=[group,thin,boundary,frame,empty,bitmap,boxed,tall,point];
  const existingTypes=Array.from({length:38-countNodes(mixed)},(_,index)=>node({id:`ordinary-${index}`,name:`ordinary ${index}`}));
  const p={...pkg([...existingTypes,...mixed]),source:'photoshop' as const,assets:{sample:noiseAsset(2,2)}};
  const payload=decodePackage(encodePackage(p));
  assert.equal(countNodes(payload.nodes),38);
  for(const rebaselinePaths of [false,true]){
    const {host,page,existing,resizes,images,commits,viewportChanges}=makeHost(rebaselinePaths);
    const issues=await importPackage(host,payload);
    const byName=(name:string)=>{
      const result=page.selection.find(node=>node.name===name);
      assert.ok(result,`missing ${name}`);
      return result;
    };
    const actualGroup=byName(group.name);
    assert.equal(actualGroup.type,'GROUP');
    assert.deepEqual(actualGroup.children.map(node=>node.name),[vertical.name,horizontal.name]);
    for(const [source,target,world] of [
      [vertical,actualGroup.children[0],multiply(group.transform,vertical.transform)],
      [horizontal,actualGroup.children[1],multiply(group.transform,horizontal.transform)],
      [thin,byName(thin.name),thin.transform],
      [frameChild,byName(frame.name).children[0],multiply(frame.transform,frameChild.transform)],
    ] as const){
      const expected=toSubpaths(source.paths!,world);
      const actual=toSubpaths(toPaths(target.vectorPaths),toMatrix(target.absoluteTransform));
      assert.deepEqual(actual,expected,`editable path and control points at ${source.name}`);
      if(source.stroke){
        assert.equal(target.strokeWeight,ink.width);
        assert.equal(target.strokeCap,'ROUND');
        assert.deepEqual(target.dashPattern,ink.dash);
      }
    }
    assert.ok(resizes.every(resize=>resize.width>=minimum&&resize.height>=minimum));
    assert.ok(!resizes.some(resize=>[vertical.name,horizontal.name,thin.name,frameChild.name].includes(resize.node.name)));
    assert.ok(resizes.some(resize=>resize.node===byName(boundary.name)&&resize.width===minimum&&resize.height===boundary.height));
    assert.deepEqual([byName(frame.name).width,byName(frame.name).height,byName(frame.name).clipsContent],[.01,.01,true]);
    assert.deepEqual([byName(empty.name).width,byName(empty.name).height,byName(empty.name).fills],[.01,.01,[]]);
    assert.deepEqual([byName(bitmap.name).width,byName(bitmap.name).height],[.01,8]);
    assert.equal(images.length,1);
    assert.deepEqual([byName(boxed.name).width,byName(boxed.name).height,byName(boxed.name).characters,byName(boxed.name).textAutoResize],[.01,15,'Edit me','NONE']);
    assert.deepEqual([byName(tall.name).width,byName(tall.name).height,byName(tall.name).textAutoResize],[15,.01,'HEIGHT']);
    assert.equal(byName(point.name).textAutoResize,'WIDTH_AND_HEIGHT');
    assert.ok(!resizes.some(resize=>resize.node.name===point.name));
    assert.deepEqual([byName('ordinary 0').width,byName('ordinary 0').height],[100,80]);
    assert.equal(issues.some(issue=>issue.severity==='error'),false);
    assert.deepEqual(issues.filter(issue=>issue.code==='JSDESIGN_MINIMUM_SIZE').map(issue=>issue.nodeId).sort(),[frame.id,empty.id,bitmap.id,boxed.id].sort());
    assert.equal(page.children[0],existing);
    assert.equal(page.selection.length,p.nodes.length);
    assert.equal(page.children.length,p.nodes.length+1);
    assert.equal(commits(),1);
    assert.equal(viewportChanges(),1);
  }
});

test('jsDesign rolls back earlier roots and true groups when an unrelated native resize fails',async()=>{
  const fault=new Error('Resize failed because the unrelated host node is locked');
  const {host,page,existing,created,resizes,commits,viewportChanges}=makeHost(false,{width:20,height:30,error:fault});
  const regular=node({id:'regular',name:'ordinary completed vector'});
  const narrow=line('thin descendant',.001,12,'M0 0L0 12');
  const group=node({id:'group',name:'completed group',type:'group',width:.001,height:12,paths:undefined,children:[narrow]});
  const failing=node({id:'locked',name:'locked frame',type:'frame',width:20,height:30,paths:undefined});
  beginOperation('jsdesign','paste');
  try {
    await assert.rejects(importPackage(host,pkg([regular,group,failing])),error=>error===fault);
    const stages=operationReport()!.phases.host.stages;
    assert.deepEqual(stages.filter(stage=>stage.stage.endsWith('-failed')).map(({stage,detail})=>({stage,detail})),[
      {stage:'host:create-frame-failed',detail:{count:4,width:20,height:30}},
    ]);
    assert.ok(stages.some(stage=>stage.stage==='host:rollback'));
  } finally {finishOperation('error');}
  assert.ok(resizes.some(resize=>resize.node.type==='FRAME'&&resize.width===failing.width&&resize.height===failing.height));
  assert.ok(created.some(node=>node.type==='GROUP'));
  assert.ok(created.every(node=>node.removed));
  assert.deepEqual(page.children,[existing]);
  assert.deepEqual(page.selection,[existing]);
  assert.equal(commits(),0);
  assert.equal(viewportChanges(),0);
});
