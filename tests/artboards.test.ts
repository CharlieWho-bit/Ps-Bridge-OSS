import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareArtboards } from '../src/jsdesign/artboards';
import { exportSelection } from '../src/photoshop/adapter';
import { encodePackage, decodePackage, validatePackage } from '../src/shared/protocol';
import { multiply } from '../src/shared/geometry';
import { node, pkg, text } from './fixtures';

test('PS document size survives clipboard and becomes a native frame without resizing selected artwork',()=>{
  const p=pkg([node({id:'one',transform:[0,2,-1,0,850,240]}),node({id:'two',type:'text',paths:undefined,text:text(),transform:[1,0,0,1,900,320]})]);p.source='photoshop';
  p.sourceCanvases=[{id:'doc',name:'海报',width:1920,height:1080,left:0,top:0,nodeIds:['one','two']}];
  const original=JSON.stringify(p),out=prepareArtboards(decodePackage(encodePackage(p)));
  assert.equal(out.nodes.length,1);const frame=out.nodes[0];assert.equal(frame.type,'frame');assert.equal(frame.width,1920);assert.equal(frame.height,1080);assert.equal(frame.name,'海报');assert.equal(frame.clipsContent,true);
  assert.equal(frame.children.length,2);for(let i=0;i<2;i++){assert.deepEqual(multiply(frame.transform,frame.children[i].transform),p.nodes[i].transform);assert.equal(frame.children[i].width,p.nodes[i].width);}
  assert.equal(frame.children[1].text!.characters,p.nodes[1].text!.characters);assert.equal(JSON.stringify(p),original);assert.equal(out.sourceCanvases,undefined);
});
test('selections in different original PS artboards get separate exact frames with rebased child coordinates',()=>{
  const p=pkg([node({id:'ps-bridge-canvas-1',transform:[1,0,0,1,-80,150]}),node({id:'b',transform:[0,1,-1,0,2600,900]}),node({id:'c',transform:[1,0,0,1,-60,200]})]);p.source='photoshop';
  p.sourceCanvases=[{id:'a',name:'竖版',width:1080,height:1920,left:-100,top:100,nodeIds:['ps-bridge-canvas-1','c']},{id:'b',name:'横版',width:1920,height:1080,left:2400,top:800,nodeIds:['b']}];
  const out=prepareArtboards(p);assert.equal(out.nodes.length,2);assert.equal(out.nodes[0].id,'ps-bridge-canvas-2');assert.deepEqual(out.nodes[0].children.map(n=>n.id),['ps-bridge-canvas-1','c']);
  assert.deepEqual(out.nodes[0].children[0].transform,[1,0,0,1,20,50]);assert.deepEqual(out.nodes[1].children[0].transform,[0,1,-1,0,200,100]);
  for(const frame of out.nodes)for(const child of frame.children)assert.deepEqual(multiply(frame.transform,child.transform),p.nodes.find(n=>n.id===child.id)!.transform);
});
test('existing artboards are not wrapped again; disabling the option keeps loose layers unchanged',()=>{
  const p=pkg([node({id:'frame',type:'frame',paths:undefined,children:[node({id:'child'})]})]);p.source='photoshop';
  assert.deepEqual(prepareArtboards(p),validatePackage(p));
  const loose=pkg();loose.source='photoshop';assert.deepEqual(prepareArtboards(loose,false),validatePackage(loose));
  assert.throws(()=>prepareArtboards(loose),/缺少 PS 原画板.*更新 PS/);
  assert.deepEqual(prepareArtboards(pkg()),validatePackage(pkg()));
});
test('invalid, duplicate and foreign canvas references are rejected before wrapping or document changes',()=>{
  const p=pkg();p.source='photoshop';const canvas={id:'doc',name:'doc',width:400,height:300,left:0,top:0,nodeIds:[p.nodes[0].id]};
  for(const sourceCanvases of [[{...canvas,width:0}],[{...canvas,nodeIds:['foreign']}],[canvas,{...canvas,id:'other'}],[canvas,canvas]])assert.throws(()=>prepareArtboards({...p,sourceCanvases}));
});
test('PS export records the nearest ancestor artboard for loose layers and otherwise the document canvas',async()=>{
  const doc:any={id:50,title:'主文档',width:5000,height:3000,mode:'RGB',bitsPerChannel:8,layers:[],activeLayers:[]};
  const board:any={id:20,name:'源画板',parent:doc},nested:any={id:21,name:'未选择的父编组',parent:board};
  const selected=[{id:1,name:'A',parent:nested,layers:[],opacity:100,visible:true},{id:2,name:'B',parent:nested,layers:[],opacity:100,visible:true},{id:3,name:'C',parent:doc,layers:[],opacity:100,visible:true}];
  nested.layers=[selected[1],selected[0]];board.layers=[nested];doc.layers=[board,selected[2]];doc.activeLayers=selected;
  const reads:number[]=[],host:any={app:{documents:[doc],activeDocument:doc},core:{executeAsModal:async(fn:any)=>fn()},constants:{},action:{batchPlay:async(ds:any[])=>ds.map(d=>{
    if(d._obj!=='get')return {};const id=d._target[0]._id;reads.push(id);
    return id===20?{artboard:{artboardRect:{left:2000,top:500,right:3080,bottom:2420}}}:{bounds:{left:2050,top:550,right:2150,bottom:650}};
  })}};
  const p=await exportSelection(host),canvases=p.sourceCanvases!;
  assert.equal(canvases.length,2);const source=canvases.find(c=>c.id==='ps-artboard:20')!,document=canvases.find(c=>c.id==='ps-document:50')!;
  assert.deepEqual(source,{id:'ps-artboard:20',name:'源画板',left:2000,top:500,width:1080,height:1920,nodeIds:['1','2']});assert.equal(document.width,5000);assert.equal(document.height,3000);assert.deepEqual(document.nodeIds,['3']);
  assert.equal(reads.filter(id=>id===20).length,1);assert.equal(reads.filter(id=>id===21).length,1);assert.ok(!reads.includes(doc.id));
  const out=prepareArtboards(p);assert.equal(out.nodes.length,2);assert.deepEqual(out.nodes.find(n=>n.name==='源画板')!.children[0].transform,[1,0,0,1,50,50]);
});
