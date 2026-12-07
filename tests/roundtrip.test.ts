import test from 'node:test';
import assert from 'node:assert/strict';
import { importPackage as photoshopImport, exportSelection as photoshopExport } from '../src/photoshop/adapter';
import { importPackage as jsDesignImport } from '../src/jsdesign/adapter';
import { decodePackage, encodePackage } from '../src/shared/protocol';
import { prepareArtboards } from '../src/jsdesign/artboards';
import { pixelAsset } from '../src/shared/pixels';
import { rectanglePath, toSubpaths } from '../src/shared/geometry';
import type { Matrix } from '../src/shared/model';
import { node, pkg } from './fixtures';

// A stateful Photoshop stand-in. Descriptors are built from what the import
// wrote, in the shape a real layer `get` returns: percent units, a work path
// that becomes the vector mask, and the handle inversion seen in mask readback.
function photoshop(){
  const px=(value:number)=>({_unit:'pixelsUnit',_value:value}),percent=(value:number)=>({_unit:'percentUnit',_value:value}),value=(v:any)=>typeof v==='number'?v:v._value;
  const box=(b:{left:number;top:number;right:number;bottom:number})=>({_obj:'rectangle',left:px(b.left),top:px(b.top),right:px(b.right),bottom:px(b.bottom)});
  let nextId=100;
  class Layer{
    id=nextId++;parent:any=null;layers:Layer[]|undefined;kind='normal';isArtboard=false;artboardRect:{left:number;top:number;right:number;bottom:number}|undefined;
    visible=true;opacity=100;blendMode='normal';fill:any;strokeStyle:any;textKey:any;effects:any;vectorMask:any;pixels:{left:number;top:number;width:number;height:number;data:Uint8Array}|null=null;
    constructor(public doc:Doc,public name:string){}
    own():any{
      if(this.pixels)return {left:this.pixels.left,top:this.pixels.top,right:this.pixels.left+this.pixels.width,bottom:this.pixels.top+this.pixels.height};
      if(this.vectorMask){const p:number[][]=this.vectorMask.flatMap((c:any)=>c.points.flatMap((q:any)=>[q.anchor,q.left,q.right]));return {left:Math.min(...p.map(v=>v[0])),top:Math.min(...p.map(v=>v[1])),right:Math.max(...p.map(v=>v[0])),bottom:Math.max(...p.map(v=>v[1]))};}
      if(this.textKey){const m=this.textKey.transform,b=this.textKey.textShape[0].bounds;return {left:m.tx+value(b.left),top:m.ty+value(b.top),right:m.tx+value(b.right),bottom:m.ty+value(b.bottom)};}
      return null;
    }
    get boundsNoEffects():any{
      const own=this.own();if(own)return own;
      const boxes:number[][]=(this.layers??[]).map(l=>[l.boundsNoEffects.left,l.boundsNoEffects.top,l.boundsNoEffects.right,l.boundsNoEffects.bottom]);
      return boxes.length?{left:Math.min(...boxes.map(b=>b[0])),top:Math.min(...boxes.map(b=>b[1])),right:Math.max(...boxes.map(b=>b[2])),bottom:Math.max(...boxes.map(b=>b[3]))}:{left:0,top:0,right:0,bottom:0};
    }
    siblings(){return (this.parent?this.parent.layers:this.doc.layers) as Layer[];}
    async move(target:Layer,placement:string){
      this.siblings().splice(this.siblings().indexOf(this),1);
      if(placement==='inside'){this.parent=target;target.layers!.unshift(this);}
      else {this.parent=target.parent;const list=target.siblings();list.splice(list.indexOf(target),0,this);}
    }
    async translate(dx:number,dy:number){
      if(this.pixels){this.pixels.left+=dx;this.pixels.top+=dy;}
      if(this.vectorMask)for(const c of this.vectorMask)for(const p of c.points)for(const k of ['anchor','left','right'])p[k]=[p[k][0]+dx,p[k][1]+dy];
      if(this.textKey){this.textKey.transform.tx+=dx;this.textKey.transform.ty+=dy;}
    }
    async delete(){this.siblings().splice(this.siblings().indexOf(this),1);}
  }
  class Doc{
    id=1;title='文档';width=px(2000);height=px(2000);resolution=72;mode='RGB';bitsPerChannel=8;layers:Layer[]=[];activeLayers:Layer[]=[];workPath:any;
    byId(id:number):Layer{const find=(list:Layer[]):Layer|undefined=>{for(const l of list){if(l.id===id)return l;const hit=l.layers&&find(l.layers);if(hit)return hit;}};return find(this.layers)!;}
    top(layer:Layer){this.layers.unshift(layer);this.activeLayers=[layer];return layer;}
    descriptor(l:Layer){
      const d:any={_obj:'layer',layerID:l.id,name:l.name,visible:l.visible,opacity:percent(l.opacity),fillOpacity:percent(100),mode:{_value:l.blendMode},
        bounds:box(l.boundsNoEffects),boundsNoEffects:box(l.boundsNoEffects),hasUserMask:false,hasFilterMask:false,hasVectorMask:!!l.vectorMask,layerEffects:{_obj:'null'}};
      if(l.isArtboard)d.artboard={_obj:'artboard',artboardRect:box(l.artboardRect!),color:l.fill.color};
      if(l.fill)d.adjustment=[l.fill];if(l.strokeStyle)d.strokeStyle=l.strokeStyle;
      if(l.textKey)d.textKey={...l.textKey,orientation:{_value:'horizontal'},textStyleRange:l.textKey.textStyleRange.map((r:any)=>({...r,textStyle:{...r.textStyle,fontName:'Example Sans',fontStyleName:r.textStyle.fontPostScriptName==='ExampleSans-Bold'?'Bold':'Regular',baselineShift:px(0),horizontalScale:percent(100),verticalScale:percent(100)}}))};
      return d;
    }
    pathItems={add:(name:string,native:any[])=>{this.workPath={name,contours:native.map(s=>({closed:s.closed,operation:s.operation,points:s.entireSubPath.map((p:any)=>({anchor:p.anchor,left:p.rightDirection,right:p.leftDirection}))}))};return {name};}};
    createPixelLayer=async({name,opacity}:any)=>{const l=this.top(new Layer(this,name));l.pixels={left:0,top:0,width:0,height:0,data:new Uint8Array(0)};l.opacity=opacity??100;return l;};
    createLayerGroup=async({name}:any)=>{const l=this.top(new Layer(this,name));l.layers=[];l.kind='group';return l;};
    createTextLayer=async({name,contents,fontSize,position}:any)=>{
      const l=this.top(new Layer(this,name));l.kind='text';
      l.textKey={textKey:contents,textShape:[{bounds:{left:px(0),top:px(0),right:px(0),bottom:px(0)}}],transform:{xx:1,xy:0,yx:0,yy:1,tx:position.x,ty:position.y},textStyleRange:[{from:0,to:contents.length,textStyle:{size:px(fontSize??12)}}]};
      return l;
    };
  }
  const doc=new Doc(),fonts=[{family:'Example Sans',style:'Regular',postScriptName:'ExampleSans-Regular'},{family:'Example Sans',style:'Bold',postScriptName:'ExampleSans-Bold'}];
  const host:any={doc,app:{documents:[doc],activeDocument:doc,fonts,SolidColor:class{rgb:any={};},SubPathInfo:class{},PathPointInfo:class{}},
    constants:{ShapeOperation:{SHAPEADD:'add'},PointKind:{SMOOTHPOINT:'smooth',CORNERPOINT:'corner'},ElementPlacement:{PLACEINSIDE:'inside',PLACEBEFORE:'before'},AnchorPosition:{TOPLEFT:'topLeft'},LayerKind:{NORMAL:'normal'}},
    core:{executeAsModal:async(fn:any)=>fn({hostControl:{suspendHistory:async()=>1,resumeHistory:async()=>{}},isCancelled:false})},
    imaging:{createImageDataFromBuffer:async(data:Uint8Array,o:any)=>({data,width:o.width,height:o.height,components:4,dispose(){}}),
      putPixels:async(o:any)=>{const l=doc.byId(o.layerID);l.pixels={left:0,top:0,width:o.imageData.width,height:o.imageData.height,data:o.imageData.data};},
      getPixels:async(o:any)=>{const p=doc.byId(o.layerID).pixels!;return {sourceBounds:{left:p.left,top:p.top},imageData:{width:p.width,height:p.height,components:4,getData:async()=>p.data,dispose(){}}};}},
    action:{batchPlay:async(ds:any[])=>{
      const out:any[]=[];
      for(const d of ds){
        const t=d._target??[];
        if(d._obj==='get'){
          if(t[0]._ref==='layer'){out.push(doc.descriptor(doc.byId(t[0]._id)));continue;}
          const layerRef=t.find((x:any)=>x._ref==='layer');
          const l=layerRef?doc.byId(layerRef._id):doc.activeLayers[0],pt=([x,y]:number[])=>({horizontal:px(x),vertical:px(y)});
          out.push({pathContents:{pathComponents:(l?.vectorMask??[]).map((c:any)=>({shapeOperation:{_value:c.operation},subpathListKey:[{closedSubpath:c.closed,points:c.points.map((p:any)=>({anchor:pt(p.anchor),backward:pt(p.left),forward:pt(p.right)}))}]}))}});continue;
        }
        if(d._obj==='select'){if(t[0]._ref==='layer')doc.activeLayers=[doc.byId(t[0]._id)];out.push({});continue;}
        if(d._obj==='delete'){doc.workPath=null;out.push({});continue;}
        if(d._obj==='make'&&t[0]._ref==='artboardSection'){
          const l=doc.top(new Layer(doc,d.using.name));l.layers=[];l.kind='group';l.isArtboard=true;
          l.artboardRect={left:value(d.artboardRect.left),top:value(d.artboardRect.top),right:value(d.artboardRect.right),bottom:value(d.artboardRect.bottom)};
          out.push({layerID:l.id});continue;
        }
        if(d._obj==='make'&&t[0]._ref==='contentLayer'){
          const l=doc.top(new Layer(doc,d.using.name));l.fill=d.using.type;l.strokeStyle=d.using.strokeStyle;l.vectorMask=doc.workPath.contours;
          out.push({layerID:l.id});continue;
        }
        if(d._obj==='make'&&d.at?._value==='vectorMask'){doc.byId(t[1]._id).vectorMask=doc.workPath.contours;out.push({});continue;}
        if(d._obj==='editArtboardEvent'){const l=doc.byId(t[0]._id);l.fill=d.artboard.color?{_obj:'solidColorLayer',color:d.artboard.color}:null;out.push({});continue;}
        if(d._obj==='set'){
          const l=doc.byId(t.find((x:any)=>x._ref==='layer')._id);
          if(d.to._obj==='layer'){if(d.to.name!==undefined)l.name=d.to.name;if(d.to.opacity!==undefined)l.opacity=d.to.opacity._value;if(d.to.mode)l.blendMode=d.to.mode._value;}
          else if(d.to._obj==='textLayer')l.textKey={...l.textKey,...d.to};
          else if(d.to._obj==='layerEffects')l.effects=d.to;
          out.push({});continue;
        }
        assert.fail('Unexpected batchPlay descriptor '+d._obj);
      }
      return out;
    }}};
  return host;
}

// Minimal jsDesign stand-in: enough tree, transform and node API for the import.
function jsDesign(){
  let id=0;
  const multiply=(a:number[][],b:number[][])=>[[a[0][0]*b[0][0]+a[0][1]*b[1][0],a[0][0]*b[0][1]+a[0][1]*b[1][1],a[0][0]*b[0][2]+a[0][1]*b[1][2]+a[0][2]],[a[1][0]*b[0][0]+a[1][1]*b[1][0],a[1][0]*b[0][1]+a[1][1]*b[1][1],a[1][0]*b[0][2]+a[1][1]*b[1][2]+a[1][2]]];
  class Node{
    id='jd-'+ ++id;parent:any=null;children:any[]=[];removed=false;width=100;height=100;name='';visible=true;opacity=1;blendMode='NORMAL';clipsContent=false;
    fills:any[]=[];strokes:any[]=[];effects:any[]=[];characters='';vectorPaths:any;strokeWeight=1;strokeAlign='INSIDE';strokeCap='NONE';strokeJoin='MITER';dashPattern:number[]=[];
    textAutoResize='NONE';textAlignHorizontal='LEFT';fontName:any;private rel=[[1,0,0],[0,1,0]];
    constructor(public type:string){}
    get relativeTransform(){return this.rel.map(r=>[...r]);}
    set relativeTransform(m:number[][]){this.rel=m.map(r=>[...r]);}
    get absoluteTransform(){return multiply(this.parent?this.parent.absoluteTransform:[[1,0,0],[0,1,0]],this.rel);}
    get absoluteRenderBounds(){const m=this.absoluteTransform;return {x:m[0][2],y:m[1][2],width:this.width,height:this.height};}
    resize(w:number,h:number){this.width=w;this.height=h;}
    appendChild(c:Node){c.parent=this;this.children.push(c);}
    remove(){this.removed=true;if(this.parent)this.parent.children=this.parent.children.filter((x:any)=>x!==this);}
    setRangeFontName(){} setRangeFontSize(){} setRangeFills(){} setRangeLetterSpacing(){} setRangeLineHeight(){} setRangeTextDecoration(){}
  }
  const page=new Node('PAGE');
  const outline=(n:Node):string=>n.type+(n.children.length?'('+n.children.map(outline).join(',')+')':'');
  const host:any={page,outline:()=>page.children.map(outline).join(' '),
    listAvailableFontsAsync:async()=>[{fontName:{family:'Example Sans',style:'Regular'}},{fontName:{family:'Example Sans',style:'Bold'}}],loadFontAsync:async()=>{},
    createFrame:()=>new Node('FRAME'),createVector:()=>new Node('VECTOR'),createText:()=>new Node('TEXT'),createRectangle:()=>new Node('RECTANGLE'),createImage:()=>({hash:'image'}),
    group:(children:Node[],parent:any)=>{
      const g=new Node('GROUP');parent.appendChild(g);
      const origin=parent.absoluteTransform;
      for(const c of children){
        const m=c.absoluteTransform;parent.children=parent.children.filter((x:any)=>x!==c);c.parent=g;g.children.push(c);
        c.relativeTransform=[[m[0][0],m[0][1],m[0][2]-origin[0][2]],[m[1][0],m[1][1],m[1][2]-origin[1][2]]];
      }
      return g;
    },
    currentPage:{appendChild:(n:Node)=>page.appendChild(n),selection:[]},viewport:{scrollAndZoomIntoView(){}},commitUndo(){}
  };
  return host;
}

const style=(overrides:any={})=>({family:'Example Sans',style:'Regular',postScriptName:'ExampleSans-Regular',size:24,color:{r:.1,g:.2,b:.3,a:1},tracking:50,leading:30,underline:false,strike:false,...overrides});
const content=():any=>({characters:'中文Mix',mode:'box',align:'left',layout:'fixed',runs:[{from:0,to:2,style:style()},{from:2,to:5,style:style({style:'Bold',postScriptName:'ExampleSans-Bold',color:{r:.8,g:0,b:.2,a:1}})}]});
const board=node({id:'board',name:'画板',type:'frame',width:400,height:300,transform:[1,0,0,1,-500,40],paths:undefined,clipsContent:true,fills:[{type:'solid',color:{r:1,g:1,b:1,a:1}}],children:[
  node({id:'image',name:'图片',type:'image',width:4,height:4,asset:'a',transform:[1,0,0,1,20,20],paths:undefined,fills:[]}),
  node({id:'group',name:'编组',type:'group',width:120,height:90,transform:[1,0,0,1,40,120],paths:undefined,fills:[],children:[
    node({id:'round',name:'圆角矩形',width:120,height:90,transform:[1,0,0,1,0,0],paths:rectanglePath(120,90,[12,12,12,12])}),
  ]}),
  node({id:'stroke',name:'描边形状',transform:[1,0,0,1,200,60],paths:[{d:'M0 0C40 0 80 40 100 80L20 60Z',winding:'nonzero'}],stroke:{paint:{type:'solid',color:{r:1,g:0,b:0,a:1}},width:3,align:'inside',cap:'butt',join:'miter',dash:[]}}),
  node({id:'title',name:'标题',type:'text',width:200,height:40,transform:[1,0,0,1,50,230],text:content(),paths:undefined,fills:[]}),
]});
const source=pkg([board]);source.assets.a=pixelAsset(new Uint8Array(64).fill(255),4,4,4);
const IDENTITY:Matrix=[1,0,0,1,0,0];
const errors=(issues:any[])=>issues.filter(i=>i.severity==='error');

test('layers the plugin pastes into Photoshop export again and import back into jsDesign',async()=>{
  const ps=photoshop();
  assert.deepEqual(errors(await photoshopImport(ps,source)),[]);
  assert.deepEqual(ps.doc.activeLayers,[ps.doc.layers.find((l:any)=>l.isArtboard)]);
  const exported=await photoshopExport(ps);
  assert.deepEqual(errors(exported.issues),[]);
  assert.equal(exported.nodes.length,1);
  const [frame]=exported.nodes,original=source.nodes[0];
  assert.equal(frame.type,'frame');assert.deepEqual([frame.width,frame.height],[400,300]);
  // Photoshop drops the source page offset; every child keeps its place relative to the artboard.
  assert.deepEqual(frame.children.map(n=>n.type),['image','group','vector','text']);
  assert.deepEqual(frame.children.map(n=>n.transform.slice(4)),original.children.map(n=>n.transform.slice(4)));
  const transferred=decodePackage(encodePackage(exported));
  assert.equal(transferred.assets[frame.children[0].asset!].width,4);
  assert.deepEqual(frame.children[1].children.map(n=>n.type),['vector']);
  const anchors=(paths:NonNullable<typeof frame.paths>)=>toSubpaths(paths,IDENTITY).flatMap(c=>c.points.flatMap(p=>[...p.anchor,...p.left,...p.right]));
  // Path strings round their numbers, so handles may differ in the last floating digits.
  const sameAnchors=(a:number[],b:number[])=>assert.ok(a.length===b.length&&a.every((v,i)=>Math.abs(v-b[i])<1e-9),`path points differ: ${a} vs ${b}`);
  sameAnchors(anchors(frame.children[1].children[0].paths!),anchors(original.children[1].children[0].paths!));
  sameAnchors(anchors(frame.children[2].paths!),anchors(original.children[2].paths!));
  assert.deepEqual(frame.children[2].stroke,original.children[2].stroke);
  assert.equal(frame.children[3].text!.characters,'中文Mix');
  assert.deepEqual(frame.children[3].text!.runs.map(r=>[r.from,r.to,r.style.family,r.style.style,r.style.size,r.style.color]),original.children[3].text!.runs.map(r=>[r.from,r.to,r.style.family,r.style.style,r.style.size,r.style.color]));
  const jd=jsDesign();
  assert.deepEqual(errors(await jsDesignImport(jd,prepareArtboards(transferred))),[]);
  assert.equal(jd.outline(),'FRAME(RECTANGLE,GROUP(VECTOR),VECTOR,TEXT)');
});
