import test from 'node:test';
import assert from 'node:assert/strict';
import { toSubpaths, fromSubpaths, multiply, inverse, apply, rectanglePath, ellipsePath } from '../src/shared/geometry';
test('empty PS subpaths produce no SVG while a closed single-anchor cubic loop survives',()=>{
  assert.deepEqual(fromSubpaths([]),[]);
  assert.deepEqual(fromSubpaths([{closed:true,operation:'add',points:[]}]),[]);
  const paths=[{d:'M0 0C20 0 0 20 0 0Z',winding:'nonzero' as const}],sub=toSubpaths(paths);
  assert.equal(sub.length,1);assert.equal(sub[0].points.length,1);assert.equal(toSubpaths(fromSubpaths(sub)).length,1);
});
test('SVG arcs become genuine Bezier curves, not straight segments',()=>{
  const [path]=toSubpaths([{d:'M0 50A50 50 0 0 1 100 50',winding:'nonzero'}]);
  assert.equal(path.closed,false);assert.equal(path.points[path.points.length-1].anchor[0],100);
  assert.ok(path.points.some(p=>Math.hypot(p.right[0]-p.anchor[0],p.right[1]-p.anchor[1])>10));
});
test('a diamond retains its four original vertices',()=>{
  const [path]=toSubpaths([{d:'M50 0L100 50L50 100L0 50Z',winding:'nonzero'}]);
  assert.deepEqual(path.points.map(p=>p.anchor),[[50,0],[100,50],[50,100],[0,50]]);
});
test('cubic and quadratic handles survive conversion',()=>{
  const [path]=toSubpaths([{d:'M0 0C10 20 30 40 50 60Q80 90 100 0',winding:'nonzero'}]);
  assert.deepEqual(path.points[0].right,[10,20]);assert.deepEqual(path.points[1].left,[30,40]);
  assert.deepEqual(path.points[1].right,[70,80]);assert.deepEqual(path.points[2].left,[86.66666666666667,60]);
});
test('nested affine transforms compose and invert with subpixel precision',()=>{
  const a:[number,number,number,number,number,number]=[0,2,-2,0,100,200],b:[number,number,number,number,number,number]=[1,0,.2,1,12,16];
  const point:[number,number]=[3.25,-5];const result=apply(inverse(multiply(a,b)),apply(multiply(a,b),point));
  assert.ok(Math.abs(result[0]-point[0])<1e-9);assert.ok(Math.abs(result[1]-point[1])<1e-9);
});
test('even-odd holes stay in a compound path',()=>{
  const p=toSubpaths([{d:'M0 0H100V100H0ZM20 20H80V80H20Z',winding:'evenodd'}]);
  assert.equal(p.length,2);assert.ok(p.every(c=>c.operation==='xor'));
  const back=fromSubpaths(p);assert.equal(back.length,1);assert.equal(back[0].winding,'evenodd');assert.equal(toSubpaths(back).length,2);
});
test('nonzero reversed contour remains subtractive',()=>{
  const p=toSubpaths([{d:'M0 0H100V100H0ZM20 20V80H80V20Z',winding:'nonzero'}]);
  assert.deepEqual(p.map(s=>s.operation),['add','subtract']);
  assert.deepEqual(toSubpaths(fromSubpaths(p)).map(s=>s.operation),['add','subtract']);
});
test('opposite winding preserves a detached glyph and subtracts only its enclosed hole',()=>{
  const paths=toSubpaths([{
    d:'M0 0H100V100H0Z M125 25H145V45H125Z M110 0V80H160V0Z',
    winding:'nonzero',
  }]);
  assert.deepEqual(paths.map(s=>[s.points[0].anchor,s.operation]),[
    [[0,0],'add'],[[110,0],'add'],[[125,25],'subtract'],
  ]);
});
test('nonzero uses the cumulative winding of nested outlines',()=>{
  const paths=toSubpaths([{
    d:'M0 0H100V100H0Z M10 10H90V90H10Z M20 20V80H80V20Z M30 30V70H70V30Z M40 40H60V60H40Z',
    winding:'nonzero',
  }]);
  assert.deepEqual(paths.map(s=>s.operation),['add','add','add','subtract','add']);
});
test('a curved two-anchor hole retains its winding without a polygonal approximation',()=>{
  const p=toSubpaths([{d:'M0 0H100V100H0ZM30 50C30 80 70 80 70 50C70 20 30 20 30 50Z',winding:'nonzero'}]);
  assert.equal(p[1].points.length,2);assert.equal(p[1].operation,'subtract');
  assert.deepEqual(toSubpaths(fromSubpaths(p)).map(s=>s.operation),['add','subtract']);
});
test('real rounded corners and ellipses contain curved handles',()=>{
  for(const paths of [rectanglePath(100,80,[12,20,8,0]),ellipsePath(100,80)]){
    const [sub]=toSubpaths(paths);assert.equal(sub.closed,true);assert.ok(sub.points.some(p=>p.left[0]!==p.anchor[0]||p.left[1]!==p.anchor[1]));
  }
});
test('invalid paths and singular transforms fail before document mutation',()=>{
  assert.throws(()=>toSubpaths([{d:'M0 0 Lnot a path',winding:'nonzero'}]));
  assert.throws(()=>inverse([0,0,0,0,0,0]));
});
