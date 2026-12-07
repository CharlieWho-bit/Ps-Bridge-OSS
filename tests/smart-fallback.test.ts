import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSelection as jsExport, importPackage as jsImport } from '../src/jsdesign/adapter';
import { exportSelection as psExport, importPackage as psImport, preflightPhotoshop } from '../src/photoshop/adapter';
import { pixelAsset } from '../src/shared/pixels';
import { decodePackage, encodePackage, fromBase64, OperationCancelled } from '../src/shared/protocol';
import { multiply } from '../src/shared/geometry';
import { node, pkg, text } from './fixtures';

const pngBytes = (w = 2, h = 2, rgba?: Uint8Array) =>
  fromBase64(pixelAsset(rgba ?? new Uint8Array(w * h * 4).fill(200), w, h, 4).data);

test('jsDesign Smart Fidelity keeps normal layers editable and rasterizes only complex nodes at exact render bounds', async () => {
  const tr = (x: number, y: number) => [[1, 0, x], [0, 1, y]];
  const font = { family: 'Example Sans', style: 'Regular' };
  const solid = (r: number, g: number, b: number) => [{ type: 'SOLID', color: { r, g, b } }];
  let exportCount = 0;

  const plainText = {
    id: 'plain-text', name: '普通标题', type: 'TEXT', width: 120, height: 30,
    relativeTransform: tr(20, 20), absoluteTransform: tr(20, 20),
    characters: '促销标题',
    getStyledTextSegments: () => [{ start: 0, end: 4, fontName: font, fontSize: 24, fills: solid(0, 0, 0) }],
  };
  const strokedText = {
    id: 'stroked-text', name: '描边价格', type: 'TEXT', width: 100, height: 40,
    relativeTransform: tr(20, 60), absoluteTransform: tr(20, 60),
    absoluteRenderBounds: { x: 16, y: 56, width: 112, height: 50 },
    characters: '¥99',
    strokes: solid(1, 1, 1), strokeWeight: 2,
    getStyledTextSegments: () => [{ start: 0, end: 3, fontName: font, fontSize: 32, fills: solid(1, 0, 0) }],
    async exportAsync() { exportCount++; return pngBytes(112, 50); },
  };
  const roundedPhoto = {
    id: 'rounded-photo', name: '圆角主图', type: 'RECTANGLE', width: 80, height: 80,
    cornerRadius: 16,
    relativeTransform: tr(160, 20), absoluteTransform: tr(160, 20),
    absoluteRenderBounds: { x: 158, y: 18, width: 88, height: 90 },
    fills: [{ type: 'IMAGE' }],
    effects: [{ type: 'DROP_SHADOW', color: { r: 0, g: 0, b: 0, a: 0.3 }, offset: { x: 0, y: 4 }, radius: 6, spread: 0, blendMode: 'MULTIPLY', visible: true }],
    async exportAsync() { exportCount++; return pngBytes(88, 90); },
    clone() { assert.fail('Rounded photo with shadow should use raster fallback exportAsync directly'); },
  };
  const buttonLabel = {
    id: 'btn-label', name: '按钮文案', type: 'TEXT', width: 60, height: 20,
    relativeTransform: tr(10, 5), absoluteTransform: tr(30, 125),
    characters: '立即抢购',
    getStyledTextSegments: () => [{ start: 0, end: 4, fontName: font, fontSize: 14, fills: solid(1, 1, 1) }],
  };
  const strokedButton = {
    id: 'btn-frame', name: '描边按钮', type: 'FRAME', width: 80, height: 30,
    clipsContent: false, cornerRadius: 8,
    relativeTransform: tr(20, 120), absoluteTransform: tr(20, 120),
    fills: solid(1, 0.2, 0.2), strokes: solid(1, 0.8, 0), strokeWeight: 2,
    children: [buttonLabel],
  };
  const maskShape = {
    id: 'mask-circle', name: '遮罩圆', type: 'ELLIPSE', width: 40, height: 40, isMask: true,
    relativeTransform: tr(0, 0), absoluteTransform: tr(200, 120), fills: solid(0, 0, 0),
  };
  const maskedRect = {
    id: 'masked-rect', name: '被遮罩图形', type: 'RECTANGLE', width: 60, height: 60,
    relativeTransform: tr(0, 0), absoluteTransform: tr(200, 120), fills: solid(0, 0.5, 1),
  };
  const maskedGroup = {
    id: 'mask-group', name: '蒙版徽章组', type: 'GROUP', width: 60, height: 60,
    relativeTransform: tr(200, 120), absoluteTransform: tr(200, 120),
    absoluteRenderBounds: { x: 200, y: 120, width: 40, height: 40 },
    children: [maskShape, maskedRect],
    async exportAsync() { exportCount++; return pngBytes(40, 40); },
  };
  const artboard = {
    id: 'board', name: '电商海报', type: 'FRAME', width: 400, height: 300, clipsContent: true,
    relativeTransform: tr(0, 0), absoluteTransform: tr(0, 0),
    fills: solid(1, 1, 1),
    children: [plainText, strokedText, roundedPhoto, strokedButton, maskedGroup],
  };

  const host = { currentPage: { selection: [artboard], children: [artboard] } };
  const result = decodePackage(encodePackage(await jsExport(host, undefined, true, undefined, true)));
  assert.equal(result.issues.filter(i => i.severity === 'error').length, 0);
  assert.equal(preflightPhotoshop(result).filter(i => i.severity === 'error').length, 0);
  // Stroked text + rounded photo with shadow rasterize; simple vector mask group stays NATIVE editable!
  assert.equal(exportCount, 2);

  const children = result.nodes[0].children;
  assert.equal(children.find(c => c.id === 'plain-text')?.type, 'text');
  assert.equal(children.find(c => c.id === 'stroked-text')?.type, 'image');
  assert.deepEqual(children.find(c => c.id === 'stroked-text')?.transform, [1, 0, 0, 1, 16, 56]);
  assert.equal(children.find(c => c.id === 'rounded-photo')?.type, 'image');
  assert.deepEqual(children.find(c => c.id === 'rounded-photo')?.transform, [1, 0, 0, 1, 158, 18]);
  const maskGroupOut = children.find(c => c.id === 'mask-group')!;
  assert.equal(maskGroupOut.type, 'group');
  assert.equal(maskGroupOut.children[0].isMask, true);
  assert.equal(maskGroupOut.children[1].type, 'vector');

  // Stroked button stays editable: rounded background + editable text + vector border!
  const button = children.find(c => c.id === 'btn-frame')!;
  assert.equal(button.type, 'frame');
  assert.equal(button.children.some(c => c.id === 'btn-label' && c.type === 'text'), true);
  assert.equal(button.children.some(c => c.id === 'btn-frame-stroke-border' && c.type === 'vector' && !!c.stroke), true);

  assert.equal(result.issues.filter(i => i.code === 'RASTERIZED' && i.severity === 'warning').length, 2);
});

test('jsDesign Smart Fidelity never flattens a rounded root artboard with editable children', async () => {
  const tr = (x: number, y: number) => [[1, 0, x], [0, 1, y]];
  const font = { family: 'Example Sans', style: 'Regular' };
  const label = {
    id: 'child-text', name: '保留文案', type: 'TEXT', width: 80, height: 24,
    relativeTransform: tr(20, 20), absoluteTransform: tr(20, 20),
    characters: '保持可编辑',
    getStyledTextSegments: () => [{ start: 0, end: 5, fontName: font, fontSize: 18, fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }] }],
  };
  const rootBoard = {
    id: 'rounded-root', name: '圆角海报', type: 'FRAME', width: 375, height: 667,
    clipsContent: true, cornerRadius: 24,
    relativeTransform: tr(0, 0), absoluteTransform: tr(0, 0),
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
    children: [label],
    async exportAsync() { assert.fail('Root artboard must not be flattened into a single PNG'); },
  };
  const result = await jsExport({ currentPage: { selection: [rootBoard], children: [rootBoard] } }, undefined, true, undefined, true);
  assert.equal(result.nodes[0].type, 'frame');
  assert.equal(result.nodes[0].children.some(c => c.id === 'child-text' && c.type === 'text'), true);
  assert.ok(result.issues.some(i => i.code === 'FRAME_CORNERS_APPROXIMATED' && i.severity === 'warning'));
});

test('jsDesign Smart Fidelity keeps rasterized child axis-aligned even inside a rotated group', async () => {
  const rotatedGroupWorld: [number, number, number, number, number, number] = [0, 1, -1, 0, 200, 100];
  const strokedText = {
    id: 'rot-text', name: '旋转描边字', type: 'TEXT', width: 50, height: 20,
    relativeTransform: [[1, 0, 10], [0, 1, 5]],
    absoluteTransform: [[0, -1, 195], [1, 0, 110]],
    absoluteRenderBounds: { x: 175, y: 110, width: 24, height: 54 },
    characters: 'HI', strokes: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }], strokeWeight: 2,
    getStyledTextSegments: () => [{ start: 0, end: 2, fontName: { family: 'Example Sans', style: 'Regular' }, fontSize: 16, fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }] }],
    async exportAsync() { return pngBytes(24, 54); },
  };
  const group = {
    id: 'rot-group', name: '旋转组', type: 'GROUP', width: 100, height: 100,
    relativeTransform: [[0, -1, 200], [1, 0, 100]],
    absoluteTransform: [[0, -1, 200], [1, 0, 100]],
    children: [strokedText],
  };
  const result = await jsExport({ currentPage: { selection: [group], children: [group] } }, undefined, true, undefined, true);
  const child = result.nodes[0].children[0];
  assert.equal(child.type, 'image');
  const world = multiply(rotatedGroupWorld, child.transform);
  for (const [actual, expected] of world.map((v, i) => [v, [1, 0, 0, 1, 175, 110][i]])) {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} !== ${expected}`);
  }
  assert.equal(preflightPhotoshop(result).filter(i => i.severity === 'error').length, 0);
});

test('Photoshop Smart Fidelity handles default global light, perceptual/dither gradients, and routes complex effects/text to single-layer PNG', async () => {
  const b = { left: 10, top: 20, right: 110, bottom: 70 };
  const makeLayer = (id: number, name: string, kind: string, d: any) => ({
    id, name, kind, opacity: 100, visible: true, d: { bounds: b, boundsNoEffects: b, mode: { _value: 'normal' }, ...d },
  });
  const shapePath = {
    pathComponents: [{
      shapeOperation: { _value: 'add' },
      subpathListKey: [{ closedSubpath: true, points: [[10, 20], [110, 20], [110, 70], [10, 70]].map(([horizontal, vertical]) => ({ anchor: { horizontal, vertical } })) }],
    }],
  };
  const editableGlobalShadow = makeLayer(1, '全局光阴影形状', 'solidFill', {
    hasVectorMask: true,
    adjustment: [{ _obj: 'solidColorLayer', color: { red: 255, green: 0, blue: 0 } }],
    pathContents: shapePath,
    layerEffects: {
      scale: { _unit: 'percentUnit', _value: 100 },
      masterFXSwitch: true,
      dropShadow: {
        enabled: true, present: true, mode: { _value: 'multiply' },
        color: { red: 0, green: 0, blue: 0 }, opacity: { _unit: 'percentUnit', _value: 50 },
        useGlobalLight: true, distance: { _unit: 'pixelsUnit', _value: 10 }, blur: { _unit: 'pixelsUnit', _value: 4 },
      },
    },
  });
  const editablePerceptualGrad = makeLayer(2, '感知插值渐变', 'solidFill', {
    hasVectorMask: true, pathContents: shapePath,
    adjustment: [{
      _obj: 'gradientLayer', type: { _value: 'linear' }, align: true, dither: true,
      gradientsInterpolationMethod: { _value: 'perceptual' },
      angle: { _value: 0 }, scale: { _value: 100 },
      gradient: {
        gradientForm: { _value: 'customStops' },
        colors: [{ location: 0, color: { red: 255, green: 0, blue: 0 } }, { location: 4096, color: { red: 0, green: 0, blue: 255 } }],
        transparency: [{ location: 0, opacity: { _value: 100 } }, { location: 4096, opacity: { _value: 100 } }],
      },
    }],
  });
  const strokedGlowText = makeLayer(3, '描边发光字', 'text', {
    textKey: { textKey: '大促' },
    layerEffects: {
      masterFXSwitch: true,
      frameFX: { enabled: true, present: true, mode: { _value: 'normal' } },
      outerGlow: { enabled: true, present: true, mode: { _value: 'screen' }, color: { red: 255, green: 200, blue: 0 } },
    },
  });
  const warpedText = makeLayer(4, '变形文字', 'text', {
    textKey: { textKey: '拱形', warp: { warpStyle: { _value: 'warpArc' } } },
  });
  const styledPixel = makeLayer(5, '带阴影像素', 'pixel', {
    layerKind: 1,
    layerEffects: {
      masterFXSwitch: true,
      dropShadow: { enabled: true, present: true, mode: { _value: 'multiply' }, color: { red: 40, green: 0, blue: 0 } },
    },
  });
  const layers = [editableGlobalShadow, editablePerceptualGrad, strokedGlowText, warpedText, styledPixel];
  const doc: any = {
    id: 1, title: '实稿', width: 200, height: 200, mode: 'RGB', bitsPerChannel: 8,
    layers, activeLayers: layers, activeHistoryState: { id: 1 },
  };
  for (const l of layers) (l as any).parent = doc;
  const app: any = { documents: [doc], activeDocument: doc };
  doc.duplicate = async () => {
    const copy: any = {
      id: 99, width: 200, height: 200, activeHistoryState: { id: 2 },
      layers: layers.map(l => ({ ...l, id: l.id + 1000, d: structuredClone(l.d) })),
      closeWithoutSaving() { app.documents = [doc]; app.activeDocument = doc; },
    };
    app.documents.push(copy); app.activeDocument = copy;
    return copy;
  };
  const host: any = {
    app, constants: { LayerKind: { NORMAL: 'pixel', SOLIDFILL: 'solidFill' } },
    core: { async executeAsModal(fn: any) { return fn({}); } },
    action: {
      async batchPlay(actions: any[]) {
        return actions.map(a => {
          if (a._obj === 'get' && a._target[0]._property === 'globalAngle') return { globalAngle: { _unit: 'angleUnit', _value: 90 } };
          if (a._obj === 'get' && a._target[0]._ref === 'layer') {
            const current = app.activeDocument;
            return current.layers.find((l: any) => l.id === a._target[0]._id)?.d ?? {};
          }
          return {};
        });
      },
    },
    imaging: {
      async getPixels({ sourceBounds }: any) {
        const region = sourceBounds ?? b;
        const w = region.right - region.left, h = region.bottom - region.top;
        return {
          sourceBounds: region,
          imageData: { width: w, height: h, components: 4, componentSize: 8, getData: async () => new Uint8Array(w * h * 4).fill(180), dispose() {} },
        };
      },
    },
  };

  let prompted = false;
  const p = await psExport(host, undefined, true, undefined, async () => { prompted = true; return true; }, true);
  assert.equal(prompted, false, 'Selected layers should not trigger blocking confirmation in Smart Fidelity mode');
  assert.equal(p.issues.filter(i => i.severity === 'error').length, 0);

  const byId = new Map(p.nodes.map(n => [n.id, n]));
  assert.equal(byId.get('1')?.type, 'vector');
  // Global light angle 90° -> offset [0, 10]
  assert.ok(Math.abs((byId.get('1')?.effects?.[0].offset[0] ?? 99) - 0) < 1e-6);
  assert.ok(Math.abs((byId.get('1')?.effects?.[0].offset[1] ?? 99) - 10) < 1e-6);
  assert.equal(byId.get('2')?.type, 'vector');
  assert.equal(byId.get('2')?.fills[0].type, 'gradient');
  assert.equal(byId.get('3')?.type, 'image');
  assert.equal(byId.get('4')?.type, 'image');
  assert.equal(byId.get('5')?.type, 'image');
  assert.equal(p.issues.filter(i => i.code === 'RASTERIZED').length, 3);
});

test('jsDesign paste isolates a single failing leaf node in Smart Fidelity mode while still rolling back on cancel', async () => {
  const created: any[] = [];
  let index = 0;
  const host: any = {
    currentPage: { selection: [], appendChild(n: any) { n.parent = this; } },
    viewport: { scrollAndZoomIntoView() {} },
    listAvailableFontsAsync: async () => [],
    createVector() {
      const i = ++index;
      const n: any = {
        removed: false, remove() { this.removed = true; }, resize() {},
        set vectorPaths(_v: any) { if (i === 2) throw new Error('坏路径'); },
      };
      created.push(n);
      return n;
    },
  };
  const payload = pkg([node({ id: 'first', name: '层1' }), node({ id: 'second', name: '坏层' }), node({ id: 'third', name: '层3' })]);
  const issues = await jsImport(host, payload, undefined, { autoFallback: true });
  assert.equal(host.currentPage.selection.length, 2);
  assert.equal(created[0].removed, false);
  assert.equal(created[1].removed, true);
  assert.equal(created[2].removed, false);
  assert.ok(issues.some(i => i.code === 'NODE_CREATE_FAILED' && i.nodeId === 'second' && i.severity === 'warning'));

  // Cancellation must still roll back everything even when autoFallback is true.
  let checks = 0;
  await assert.rejects(
    jsImport(host, payload, undefined, { autoFallback: true, shouldCancel: () => ++checks > 1 }),
    OperationCancelled,
  );
});

test('Photoshop paste isolates a single failing leaf node in Smart Fidelity mode and survives fully transparent PNGs', async () => {
  let nextId = 10;
  const deleted: number[] = [];
  const doc: any = {
    id: 1, mode: 'RGB', bitsPerChannel: 8, layers: [], activeLayers: [],
    createPixelLayer: async ({ name }: any) => {
      const layer = { id: ++nextId, name, parent: null, visible: true, boundsNoEffects: { left: 0, top: 0, right: 0, bottom: 0 }, delete: async () => { deleted.push(layer.id); } };
      doc.layers.push(layer);
      return layer;
    },
    pathItems: { add() { throw new Error('单层路径异常'); } },
  };
  const history: any[] = [];
  const host: any = {
    app: { fonts: [], documents: [doc], activeDocument: doc, SubPathInfo: class {}, PathPointInfo: class {} },
    constants: { ShapeOperation: { SHAPEADD: 'add' }, PointKind: { SMOOTHPOINT: 'smooth', CORNERPOINT: 'corner' }, AnchorPosition: { TOPLEFT: 'topLeft' } },
    action: { batchPlay: async (ds: any[]) => ds.map(() => ({})) },
    core: { executeAsModal: async (fn: any) => fn({ hostControl: { suspendHistory: async () => 1, resumeHistory: async (...args: any[]) => history.push(args) } }) },
    imaging: { createImageDataFromBuffer: async () => ({ dispose() {} }), putPixels: async () => {} },
  };
  const transparentPng = pixelAsset(new Uint8Array(16).fill(0), 2, 2, 4);
  const payload = pkg([
    node({ id: 'bad-vec', name: '异常矢量' }),
    node({ id: 'empty-img', name: '全透明图', type: 'image', paths: undefined, asset: 'a', width: 2, height: 2 }),
  ]);
  payload.assets.a = transparentPng;
  const issues = await psImport(host, payload, undefined, { autoFallback: true });
  assert.deepEqual(history, [[1, true]]);
  assert.ok(issues.some(i => i.code === 'NODE_CREATE_FAILED' && i.nodeId === 'bad-vec' && i.severity === 'warning'));
  assert.ok(issues.some(i => i.code === 'EMPTY_IMAGE_ASSET' && i.nodeId === 'empty-img' && i.severity === 'warning'));
});

test('a linked Photoshop artboard keeps the incompleteness of its initial import until clean reimport', async () => {
  let id=200,fail=true;
  const box={left:0,top:0,right:1,bottom:1};
  const doc:any={id:801,mode:'RGB',bitsPerChannel:8,width:1200,height:400,layers:[],activeLayers:[]};
  const layers=new Map<number,any>();
  const make=(name:string,artboard?:any)=>{
    const n:any={id:++id,name,opacity:100,visible:true,parent:null,kind:artboard?'group':'pixel',
      layers:artboard?[]:undefined,artboard,boundsNoEffects:box,async translate(){},
      async move(parent:any){doc.layers=doc.layers.filter((child:any)=>child!==n);n.parent=parent;parent.layers.unshift(n);},
      async delete(){doc.layers=doc.layers.filter((child:any)=>child!==n);},
    };
    layers.set(n.id,n);doc.layers.unshift(n);doc.activeLayers=[n];return n;
  };
  doc.createPixelLayer=async({name}:any)=>{if(fail&&name==='skipped')throw Error('simulated native leaf failure');return make(name);};
  const host:any={app:{documents:[doc],activeDocument:doc},constants:{LayerKind:{NORMAL:'pixel'},ElementPlacement:{PLACEINSIDE:'inside'}},
    core:{executeAsModal:async(fn:any)=>fn({})},
    imaging:{createImageDataFromBuffer:async()=>({dispose(){}}),putPixels:async()=>{},
      getPixels:async()=>({sourceBounds:box,imageData:{width:1,height:1,components:4,getData:async()=>new Uint8Array([255,0,0,255]),dispose(){}}})},
    action:{batchPlay:async(ds:any[])=>ds.map(d=>{
      const n=layers.get(d._target?.[0]?._id);
      if(d._obj==='make')return {layerID:make(d.using.name,d.artboardRect).id};
      if(d._obj==='get')return {bounds:box,mode:{_value:'normal'},...(n.artboard?{artboard:{artboardRect:n.artboard,artboardBackgroundType:3}}:{})};
      if(d._obj==='select')doc.activeLayers=d.selectionModifier?[...doc.activeLayers,n]:[n];
      return {};
    })},
  };
  const image=(id:string)=>node({id,name:id,type:'image',width:1,height:1,transform:[1,0,0,1,0,0],paths:undefined,asset:'rgba'});
  const frame=(id:string,children:any[])=>node({id,name:id,type:'frame',width:64,height:64,paths:undefined,fills:[],
    children,clipsContent:true,bridgeId:'jsd:'+id});
  const first=frame('first',[image('survives'),image('skipped')]),second=frame('second',[image('unrelated')]);
  const input=pkg([first,second]);
  input.assets.rgba=pixelAsset(new Uint8Array([255,0,0,255]),1,1,4);
  assert.ok((await psImport(host,input,undefined,{autoFallback:true})).some(i=>i.code==='NODE_CREATE_FAILED'&&i.nodeId==='skipped'));
  const original=doc.layers.find((layer:any)=>layer.name==='first');
  const check=async(layer:any,expected:'complete'|'partial')=>{
    doc.activeLayers=[layer];
    const output=decodePackage(encodePackage(await psExport(host)));
    assert.equal(output.nodes[0].bridgeId,'jsd:'+layer.name);
    assert.deepEqual(output.nodes[0].sourceProvenance,{scope:'whole-artboard',completeness:expected});
    assert.equal(output.issues.some(i=>i.code==='SOURCE_IMPORT_PARTIAL'),expected==='partial');
  };
  await check(original,'partial');
  await check(doc.layers.find((layer:any)=>layer.name==='second'),'complete');
  fail=false;
  await psImport(host,{...input,nodes:[first]},undefined,{autoFallback:true});
  await check(doc.layers.find((layer:any)=>layer.name==='first'&&layer!==original),'complete');
  await check(original,'partial');
});

test('0.1.47 native rounded image mask, PS clipping mask roundtrip, and spread shadows stay editable', async () => {
  const bytes = pngBytes(60, 60);
  const roundedPhoto = {
    id: 'avatar', name: '圆角头像', type: 'RECTANGLE', width: 60, height: 60, cornerRadius: 16,
    relativeTransform: [[1, 0, 10], [0, 1, 20]], absoluteTransform: [[1, 0, 10], [0, 1, 20]],
    fills: [{ type: 'IMAGE', imageHash: 'h1', scaleMode: 'FILL' }],
  };
  const spreadShape = {
    id: 'card', name: '扩展阴影卡片', type: 'RECTANGLE', width: 100, height: 80,
    relativeTransform: [[1, 0, 90], [0, 1, 20]], absoluteTransform: [[1, 0, 90], [0, 1, 20]],
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
    effects: [{ type: 'DROP_SHADOW', color: { r: 0, g: 0, b: 0, a: 0.4 }, offset: { x: 0, y: 6 }, radius: 12, spread: 4, blendMode: 'MULTIPLY', visible: true }],
  };
  const jsHost = {
    currentPage: { selection: [roundedPhoto, spreadShape], children: [roundedPhoto, spreadShape] },
    createRectangle() {
      return { resize() {}, async exportAsync() { return bytes; }, remove() {} };
    },
  };
  const exported = decodePackage(encodePackage(await jsExport(jsHost, undefined, true, undefined, true)));
  assert.equal(exported.issues.filter(i => i.severity === 'error').length, 0);
  const avatarGroup = exported.nodes.find(n => n.id === 'avatar')!;
  assert.equal(avatarGroup.type, 'group');
  assert.equal(avatarGroup.children.length, 2);
  assert.equal(avatarGroup.children[0].isMask, true);
  assert.equal(avatarGroup.children[0].type, 'vector');
  assert.equal(avatarGroup.children[1].type, 'image');
  assert.equal(exported.nodes.find(n => n.id === 'card')?.effects?.[0].spread, 4);

  // Importing the mask group into Photoshop applies native groupEvent clipping!
  const batchOps: string[] = [];
  let nextId = 50;
  const doc: any = {
    id: 1, mode: 'RGB', bitsPerChannel: 8, layers: [], activeLayers: [],
    pathItems: { add: () => ({}) },
    createLayerGroup: async ({ name }: any) => { const l = { id: ++nextId, name, parent: null, layers: [], visible: true, move: async () => {} }; doc.layers.push(l); return l; },
    createPixelLayer: async ({ name }: any) => { const l = { id: ++nextId, name, parent: null, visible: true, boundsNoEffects: { left: 0, top: 0, right: 60, bottom: 60 }, scale: async () => {}, translate: async () => {}, move: async () => {} }; doc.layers.push(l); return l; },
  };
  const psHost: any = {
    app: { fonts: [], documents: [doc], activeDocument: doc, SubPathInfo: class {}, PathPointInfo: class {} },
    constants: { ShapeOperation: { SHAPEADD: 'add' }, PointKind: { SMOOTHPOINT: 'smooth', CORNERPOINT: 'corner' }, ElementPlacement: { PLACEINSIDE: 'inside', PLACEBEFORE: 'before' }, AnchorPosition: { TOPLEFT: 'topLeft' } },
    core: { executeAsModal: async (fn: any) => fn({}) },
    imaging: { createImageDataFromBuffer: async () => ({ dispose() {} }), putPixels: async () => {} },
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        batchOps.push(d._obj);
        if (d._obj === 'make' && d._target?.[0]?._ref === 'contentLayer') {
          const l = { id: ++nextId, name: d.using.name, parent: null, visible: true, boundsNoEffects: { left: 10, top: 20, right: 70, bottom: 80 }, move: async () => {}, translate: async () => {} };
          doc.layers.push(l);
          return { layerID: l.id };
        }
        if (d._obj === 'get') return { hasVectorMask: true };
        return {};
      }),
    },
  };
  await psImport(psHost, exported, undefined, { autoFallback: true });
  assert.ok(batchOps.includes('groupEvent'), 'Photoshop import should apply native clipping mask via groupEvent');
});

test('0.1.47 PS native clipping mask exports to editable jsDesign mask group and skips unselected artboards', async () => {
  const b = { left: 0, top: 0, right: 80, bottom: 80 };
  const shapePath = { pathComponents: [{ shapeOperation: { _value: 'add' }, subpathListKey: [{ closedSubpath: true, points: [[0, 0], [80, 0], [80, 80], [0, 80]].map(([horizontal, vertical]) => ({ anchor: { horizontal, vertical } })) }] }] };
  const clippedPhoto: any = { id: 2, name: '商品图', kind: 'pixel', opacity: 100, visible: true, isClippingMask: true };
  const baseShape: any = { id: 3, name: '圆角底板', kind: 'solidFill', opacity: 100, visible: true };
  const activeBoard: any = { id: 1, name: '选中画板', kind: 'artboard', opacity: 100, visible: true, layers: [clippedPhoto, baseShape] };
  const ignoredChild: any = { id: 99, name: '其他画板子层', kind: 'pixel', opacity: 100, visible: true };
  const otherBoard: any = { id: 98, name: '未选中画板', kind: 'artboard', opacity: 100, visible: true, layers: [ignoredChild] };
  clippedPhoto.parent = activeBoard; baseShape.parent = activeBoard; ignoredChild.parent = otherBoard;
  const queriedIds: number[] = [];
  const doc: any = { id: 1, title: '多画板', width: 500, height: 500, mode: 'RGB', bitsPerChannel: 8, layers: [activeBoard, otherBoard], activeLayers: [activeBoard] };
  const host: any = {
    app: { documents: [doc], activeDocument: doc },
    constants: { LayerKind: { NORMAL: 'pixel', SOLIDFILL: 'solidFill' } },
    core: { executeAsModal: async (fn: any) => fn({}) },
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        const id = d._target?.[0]?._id;
        if (d._obj === 'get' && id != null) queriedIds.push(id);
        if (id === 1) return { artboard: { artboardRect: { left: 0, top: 0, right: 200, bottom: 200 }, artboardBackgroundType: 3 }, bounds: { left: 0, top: 0, right: 200, bottom: 200 } };
        if (id === 2) return { bounds: b, boundsNoEffects: b, mode: { _value: 'normal' }, group: true };
        if (id === 3) return { bounds: b, boundsNoEffects: b, mode: { _value: 'normal' }, hasVectorMask: true, adjustment: [{ _obj: 'solidColorLayer', color: { red: 0, green: 0, blue: 0 } }], pathContents: shapePath };
        return {};
      }),
    },
    imaging: {
      getPixels: async () => ({
        sourceBounds: b,
        imageData: { width: 80, height: 80, components: 4, componentSize: 8, getData: async () => new Uint8Array(80 * 80 * 4).fill(255), dispose() {} },
      }),
    },
  };
  const exported = await psExport(host, undefined, true, undefined, undefined, true);
  assert.ok(!queriedIds.includes(98) && !queriedIds.includes(99), 'Unselected sibling artboards must not be queried');
  const clipGroup = exported.nodes[0].children[0];
  assert.equal(clipGroup.type, 'group');
  assert.equal(clipGroup.children[0].isMask, true);
  assert.equal(clipGroup.children[0].type, 'vector');
  assert.equal(clipGroup.children[1].type, 'image');
});

test('0.1.47 large opaque PS photos use fast JPEG transport and domestic Chinese font aliases match automatically', async () => {
  const { fontCatalog, planFonts } = await import('../src/shared/fonts');
  const cnCatalog = fontCatalog([
    { fontName: { family: 'PingFang SC', style: 'Semibold' }, postScriptName: 'PingFangSC-Semibold' },
    { fontName: { family: 'Microsoft YaHei', style: 'Bold' }, postScriptName: 'MicrosoftYaHei-Bold' },
    { fontName: { family: 'Alibaba PuHuiTi', style: 'Medium' } },
  ], 'jsdesign');
  const t1 = text(); t1.runs.forEach(r => { r.style.family = '苹方-简'; r.style.style = 'Semibold'; r.style.postScriptName = undefined; });
  const t2 = text(); t2.runs.forEach(r => { r.style.family = '微软雅黑'; r.style.style = 'Bold'; r.style.postScriptName = undefined; });
  const t3 = text(); t3.runs.forEach(r => { r.style.family = '阿里巴巴普惠体'; r.style.style = 'Medium'; r.style.postScriptName = undefined; });
  const fontPlan = planFonts([
    node({ id: 't1', type: 'text', text: t1, paths: undefined }),
    node({ id: 't2', type: 'text', text: t2, paths: undefined }),
    node({ id: 't3', type: 'text', text: t3, paths: undefined }),
  ], cnCatalog);
  assert.equal(fontPlan.prompt.requests.length, 0, 'PingFang, YaHei, and Alibaba PuHuiTi should match without prompting');

  // Test JPEG opaque encoding and RELAY/2 roundtrip
  const b = { left: 0, top: 0, right: 256, bottom: 256 };
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const photo: any = { id: 10, name: '不透明大图', kind: 'pixel', opacity: 100, visible: true };
  const doc: any = { id: 1, title: 'doc', width: 256, height: 256, mode: 'RGB', bitsPerChannel: 8, layers: [photo], activeLayers: [photo] };
  const host: any = {
    app: { documents: [doc], activeDocument: doc },
    constants: { LayerKind: { NORMAL: 'pixel' } },
    core: { executeAsModal: async (fn: any) => fn({}) },
    action: { batchPlay: async (ds: any[]) => ds.map(() => ({ bounds: b, boundsNoEffects: b, mode: { _value: 'normal' } })) },
    imaging: {
      getPixels: async () => ({
        sourceBounds: b,
        imageData: { width: 256, height: 256, components: 4, componentSize: 8, getData: async () => new Uint8Array(256 * 256 * 4).fill(255), dispose() {} },
      }),
      encodeImageData: async ({ format }: any) => { assert.equal(format, 'jpeg'); return fakeJpeg; },
    },
  };
  const p = await psExport(host, undefined, true, undefined, undefined, true);
  const asset = p.assets[p.nodes[0].asset!];
  assert.equal(asset.mime, 'image/jpeg');
  const rt = decodePackage(encodePackage(p));
  assert.equal(rt.assets[rt.nodes[0].asset!].mime, 'image/jpeg');
});

test('a complete Photoshop artboard uses pluginData bridgeId to update the original at exact coordinates', async () => {
  const pluginData = new Map<any, Record<string, string>>();
  const makeNode = (type: string, id: string, name: string, x = 0, y = 0) => {
    const n: any = {
      id, type, name, children: [] as any[], removed: false,
      relativeTransform: [[1, 0, x], [0, 1, y]],
      resize(w: number, h: number) { this.width = w; this.height = h; },
      appendChild(c: any) { this.children.push(c); c.parent = this; },
      remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((k: any) => k !== this); },
      getPluginData(k: string) { return pluginData.get(this)?.[k] ?? ''; },
      setPluginData(k: string, v: string) { const map = pluginData.get(this) ?? {}; map[k] = v; pluginData.set(this, map); },
    };
    return n;
  };
  const oldBoard = makeNode('FRAME', 'old-1', '旧海报', 320, 480);
  oldBoard.setPluginData('psBridgeId', 'jsd:board-1');
  const otherBoard = makeNode('FRAME', 'other-2', '无关画板', 0, 0);
  const page: any = {
    children: [oldBoard, otherBoard], selection: [],
    appendChild(n: any) { n.parent = this; this.children.push(n); },
    insertChild(index: number, n: any) {
      this.children = this.children.filter((k: any) => k !== n);
      this.children.splice(index, 0, n);
      n.parent = this;
    },
  };
  oldBoard.parent = page; otherBoard.parent = page;
  let seq = 0;
  const host: any = {
    currentPage: page, viewport: { scrollAndZoomIntoView() {} }, commitUndo() {},
    createFrame: () => makeNode('FRAME', `new-${++seq}`, ''),
    createVector: () => makeNode('VECTOR', `new-${++seq}`, ''),
  };
  const incoming = pkg([node({ id: 'b1', name: '更新后海报', type: 'frame', paths: undefined, bridgeId: 'jsd:board-1',
    sourceProvenance: { scope: 'whole-artboard', completeness: 'complete' }, transform: [1, 0, 0, 1, 0, 0], children: [node({ id: 'v1' })] })]);
  incoming.source = 'photoshop';
  const issues = await jsImport(host, incoming, undefined, { autoFallback: true, replaceExisting: true });
  assert.equal(oldBoard.removed, true);
  assert.equal(otherBoard.removed, false);
  assert.equal(page.children[0].name, '更新后海报');
  assert.deepEqual(page.children[0].relativeTransform, [[1, 0, 320], [0, 1, 480]]);
  assert.equal(page.children[0].getPluginData('psBridgeId'), 'jsd:board-1');
  assert.ok(issues.some(i => i.code === 'REPLACED_IN_PLACE' && i.severity === 'warning'));
});

test('0.1.48 fixes: clip group uses base origin, loose doc omits shared bridgeId, and unitless chokeMatte maps as percent', async () => {
  const { readShadows } = await import('../src/photoshop/styles');
  const shadows = readShadows({
    masterFXSwitch: true,
    dropShadow: {
      enabled: true, present: true, mode: { _value: 'multiply' },
      color: { red: 0, green: 0, blue: 0 }, opacity: { _unit: 'percentUnit', _value: 40 },
      localLightingAngle: 90, distance: 4, blur: 20, chokeMatte: 25,
    },
  }, { tolerant: true });
  // 25% of 20px blur = 5px spread, 15px radius
  assert.equal(shadows[0].spread, 5);
  assert.equal(shadows[0].radius, 15);

  const b = { left: 40, top: 60, right: 120, bottom: 140 };
  const photoBox = { left: 30, top: 50, right: 130, bottom: 150 };
  const shapePath = { pathComponents: [{ shapeOperation: { _value: 'add' }, subpathListKey: [{ closedSubpath: true, points: [[40, 60], [120, 60], [120, 140], [40, 140]].map(([horizontal, vertical]) => ({ anchor: { horizontal, vertical } })) }] }] };
  const clippedPhoto: any = { id: 2, name: '商品图', kind: 'pixel', opacity: 100, visible: true, isClippingMask: true };
  const baseShape: any = { id: 3, name: '圆角底板', kind: 'solidFill', opacity: 100, visible: true };
  const doc: any = { id: 7, title: '散层文档', width: 400, height: 400, mode: 'RGB', bitsPerChannel: 8, layers: [clippedPhoto, baseShape], activeLayers: [clippedPhoto, baseShape] };
  clippedPhoto.parent = doc; baseShape.parent = doc;
  const host: any = {
    app: { documents: [doc], activeDocument: doc },
    constants: { LayerKind: { NORMAL: 'pixel', SOLIDFILL: 'solidFill' } },
    core: { executeAsModal: async (fn: any) => fn({}) },
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        const id = d._target?.[0]?._id;
        if (id === 2) return { bounds: photoBox, boundsNoEffects: photoBox, mode: { _value: 'normal' }, group: true };
        if (id === 3) return { bounds: b, boundsNoEffects: b, mode: { _value: 'normal' }, hasVectorMask: true, adjustment: [{ _obj: 'solidColorLayer', color: { red: 255, green: 255, blue: 255 } }], pathContents: shapePath };
        return {};
      }),
    },
    imaging: {
      getPixels: async () => ({
        sourceBounds: photoBox,
        imageData: { width: 100, height: 100, components: 4, componentSize: 8, getData: async () => new Uint8Array(100 * 100 * 4).fill(255), dispose() {} },
      }),
    },
  };
  const exported = await psExport(host, undefined, true, undefined, undefined, true);
  // Loose doc canvas must not stamp a shared ps-doc bridgeId that could overwrite unrelated pastes.
  assert.equal(exported.sourceCanvases?.[0].bridgeId, undefined);
  const clipGroup = exported.nodes[0];
  assert.deepEqual(clipGroup.transform, [1, 0, 0, 1, 40, 60]);
  assert.deepEqual(clipGroup.children[0].transform, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(clipGroup.children[1].transform, [1, 0, 0, 1, -10, -10]);
});

test('0.1.48 UI upgrades: collapsible options drawer persists state, shows progress bar, and groups repetitive notices', async () => {
  const { JSDOM } = await import('jsdom');
  const { readFile } = await import('node:fs/promises');
  const { mountPanel } = await import('../src/ui/panel');
  const html = await readFile(new URL('../src/ui/panel.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'https://ps-bridge.test' });
  const prevDoc = globalThis.document, prevLS = globalThis.localStorage;
  try {
    (globalThis as any).document = dom.window.document;
    (globalThis as any).localStorage = dom.window.localStorage;
    const panel = mountPanel('jsdesign', () => {});
    const get = (id: string) => dom.window.document.getElementById(id)!;
    assert.equal(get('options-drawer').style.display, 'none');
    assert.equal(get('receipt').style.display, 'none');
    assert.match(get('options-summary').textContent || '', /自动转图.*原尺寸画板.*原地更新/);
    get('options-toggle').click();
    assert.equal(get('options-drawer').style.display, '');
    const sf = get('smart-fallback') as HTMLInputElement;
    sf.checked = false; sf.dispatchEvent(new dom.window.Event('change'));
    assert.match(get('options-summary').textContent || '', /严格模式/);
    assert.equal(JSON.parse(dom.window.localStorage.getItem('psbridge.options.jsdesign')!).smartFallback, false);

    // Determinate progress bar responds to "index / total" progress messages.
    await panel.receive({ type: 'progress', message: '正在创建图层 5 / 10：标题' });
    assert.equal(get('progress-track').style.display, '');
    assert.equal(get('progress-fill').style.width, '50%');

    // Silent lossless info notices do not pop open the conversion report.
    await panel.receive({
      type: 'complete', count: 4, issues: [
        { severity: 'warning', code: 'MASK_NATIVE', nodeId: '1', nodeName: '圆角图', message: '已拆为蒙版' },
        { severity: 'warning', code: 'COLOR_OVERLAY_FILL', nodeId: '2', nodeName: '文字', message: '已转为文字色' },
      ],
    });
    assert.equal(get('report').style.display, 'none');

    // Repetitive low-priority warnings collapse into one grouped row while RASTERIZED stays itemized.
    await panel.receive({
      type: 'complete', count: 10, issues: [
        { severity: 'warning', code: 'STYLE_EXPERIMENTAL', nodeId: '1', nodeName: 'a', message: '渐变受限映射' },
        { severity: 'warning', code: 'STYLE_EXPERIMENTAL', nodeId: '2', nodeName: 'b', message: '渐变受限映射' },
        { severity: 'warning', code: 'STYLE_EXPERIMENTAL', nodeId: '3', nodeName: 'c', message: '渐变受限映射' },
        { severity: 'warning', code: 'RASTERIZED', nodeId: '4', nodeName: '描边字', message: '已自动转图' },
      ],
    });
    assert.equal(get('progress-track').style.display, 'none');
    assert.match(get('report-label').textContent || '', /转图 1.*提示 3/);
    const rows = get('report-items').querySelectorAll('.issue');
    assert.equal(rows.length, 2, '3 repetitive STYLE_EXPERIMENTAL rows should collapse into 1 grouped row');
    assert.match(rows[0].textContent || '', /已转图.*描边字/);
    assert.match(rows[1].textContent || '', /汇总.*3 个图层/);
  } finally {
    (globalThis as any).document = prevDoc;
    (globalThis as any).localStorage = prevLS;
    dom.window.close();
  }
});

test('0.1.49 Smart Fidelity rasterizes mirrored and skewed images without tripping IMAGE_SKEW preflight', async () => {
  const flipped = {
    id: 'flipped-img', name: '水平镜像装饰', type: 'RECTANGLE', width: 100, height: 60,
    relativeTransform: [[-1, 0, 120], [0, 1, 30]],
    absoluteTransform: [[-1, 0, 120], [0, 1, 30]],
    absoluteRenderBounds: { x: 20, y: 30, width: 100, height: 60 },
    fills: [{ type: 'IMAGE', imageHash: 'h-flip', scaleMode: 'FILL' }],
    async exportAsync() { return pngBytes(100, 60); },
    clone() { assert.fail('Visible mirrored image should export read-only via exportAsync without cloning'); },
  };
  const skewed = {
    id: 'skewed-img', name: '斜切光斑', type: 'RECTANGLE', width: 80, height: 40,
    relativeTransform: [[1, 0.35, 10], [0, 1, 100]],
    absoluteTransform: [[1, 0.35, 10], [0, 1, 100]],
    absoluteRenderBounds: { x: 10, y: 100, width: 94, height: 40 },
    fills: [{ type: 'IMAGE', imageHash: 'h-skew', scaleMode: 'FILL' }],
    async exportAsync() { return pngBytes(94, 40); },
  };
  const artboard = {
    id: 'poster', name: '电商主图', type: 'FRAME', width: 400, height: 400, clipsContent: true,
    relativeTransform: [[1, 0, 0], [0, 1, 0]], absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
    children: [flipped, skewed],
  };
  const exported = decodePackage(encodePackage(await jsExport({ currentPage: { selection: [artboard], children: [artboard] } }, undefined, true, undefined, true)));
  assert.equal(exported.issues.filter(i => i.severity === 'error').length, 0);
  assert.equal(preflightPhotoshop(exported).filter(i => i.severity === 'error').length, 0);
  const outFlip = exported.nodes[0].children.find(c => c.id === 'flipped-img')!;
  const outSkew = exported.nodes[0].children.find(c => c.id === 'skewed-img')!;
  assert.equal(outFlip.type, 'image');
  assert.deepEqual(outFlip.transform, [1, 0, 0, 1, 20, 30]);
  assert.equal(outSkew.type, 'image');
  assert.deepEqual(outSkew.transform, [1, 0, 0, 1, 10, 100]);
  assert.equal(exported.issues.filter(i => i.code === 'RASTERIZED').length, 2);
});

test('0.1.49 jsDesign copy is strictly non-destructive: uses isolated temp rectangle and never mutates or deletes source nodes', async () => {
  const bytes = pngBytes(80, 80);
  // Case A: host.createRectangle is available -> plain IMAGE rectangle inside INSTANCE never calls source.clone/remove or mutates relativeTransform.
  let createdRects = 0, removedRects = 0;
  const origTransform = [[1, 0, 15], [0, 1, 25]];
  const redFrame: any = {
    id: 'red-border', name: '红框装饰', type: 'RECTANGLE', width: 80, height: 80,
    relativeTransform: origTransform, absoluteTransform: [[1, 0, 15], [0, 1, 25]],
    fills: [{ type: 'IMAGE', imageHash: 'h-red', scaleMode: 'FILL' }],
    clone() { assert.fail('Plain IMAGE rectangle must use isolated host.createRectangle instead of cloning live source node'); },
    remove() { assert.fail('Copy must NEVER remove a live source node'); },
  };
  const inst: any = {
    id: 'inst-1', name: '红框组件', type: 'INSTANCE', width: 100, height: 100, clipsContent: false,
    relativeTransform: [[1, 0, 0], [0, 1, 0]], absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    fills: [], children: [redFrame],
  };
  redFrame.parent = inst;
  const hostA = {
    currentPage: { selection: [inst], children: [inst] },
    createRectangle() {
      createdRects++;
      return {
        id: `temp-rect-${createdRects}`, removed: false,
        resize() {}, async exportAsync() { return bytes; },
        remove() { this.removed = true; removedRects++; },
      };
    },
  };
  const resA = await jsExport(hostA, undefined, true, undefined, true);
  assert.equal(createdRects, 1);
  assert.equal(removedRects, 1);
  assert.deepEqual(redFrame.relativeTransform, origTransform);
  assert.equal(resA.nodes[0].children[0].type, 'image');

  // Case B: host.createRectangle unavailable AND broken source.clone() returns source itself (same id) -> never mutates or removes source!
  let readOnlyExported = false;
  const brokenSource: any = {
    id: 'broken-img', name: '组件内图片', type: 'RECTANGLE', width: 50, height: 50,
    relativeTransform: [[1, 0, 40], [0, 1, 60]], absoluteTransform: [[1, 0, 40], [0, 1, 60]],
    fills: [{ type: 'IMAGE', imageHash: 'h-2', scaleMode: 'FILL' }],
    clone() { return this; },
    remove() { assert.fail('Must NEVER call remove() when clone() returns source itself'); },
    async exportAsync() { readOnlyExported = true; return bytes; },
  };
  const resB = await jsExport({ currentPage: { selection: [brokenSource], children: [brokenSource] } }, undefined, true, undefined, true);
  assert.equal(readOnlyExported, true);
  assert.deepEqual(brokenSource.relativeTransform, [[1, 0, 40], [0, 1, 60]]);
  assert.equal(resB.nodes[0].type, 'image');

  // Case C: fallback clone() returns a separate node inside a GROUP -> reparents clone to currentPage BEFORE resetting relativeTransform.
  let reparentedBeforeTransform = false;
  const group: any = { id: 'grp', name: '编组', type: 'GROUP', width: 100, height: 100, relativeTransform: [[1, 0, 10], [0, 1, 20]], absoluteTransform: [[1, 0, 10], [0, 1, 20]], children: [] };
  const pageC: any = {
    selection: [group], children: [group],
    appendChild(n: any) { n.parent = pageC; },
  };
  const childImg: any = {
    id: 'grp-img', name: '组内图', type: 'RECTANGLE', width: 40, height: 40, parent: group,
    relativeTransform: [[1, 0, 10], [0, 1, 20]], absoluteTransform: [[1, 0, 10], [0, 1, 20]],
    fills: [{ type: 'IMAGE', imageHash: 'h-3', scaleMode: 'FILL' }],
    clone() {
      let rt: any = [[1, 0, 10], [0, 1, 20]];
      const c: any = {
        id: 'grp-img-clone', parent: group, removed: false,
        get relativeTransform() { return rt; },
        set relativeTransform(v: any) {
          if (this.parent === pageC) reparentedBeforeTransform = true;
          else assert.fail('Clone must be reparented to currentPage before mutating relativeTransform');
          rt = v;
        },
        async exportAsync() { return bytes; },
        remove() { this.removed = true; },
      };
      return c;
    },
  };
  group.children = [childImg];
  await jsExport({ currentPage: pageC }, undefined, true, undefined, true);
  assert.equal(reparentedBeforeTransform, true);
});

test('0.1.50 cropped images export directly via read-only exportAsync without createRectangle squish, and leading newline ignores solid/gradient mismatch', async () => {
  const bytes = pngBytes(281, 802);
  let directExportCalls = 0;
  const croppedBottle = {
    id: '1:56', name: '大紫瓶', type: 'RECTANGLE', width: 281, height: 802,
    relativeTransform: [[1, 0, 144], [0, 1, 82]],
    absoluteTransform: [[1.0000001, 0, 144], [0, 0.9999989, 82]],
    fills: [{ type: 'IMAGE', imageHash: 'h-bottle', scaleMode: 'CROP', imageTransform: [[0.44, 0, 0.28], [0, 0.76, 0.12]] }],
    async exportAsync() { directExportCalls++; return bytes; },
    clone() { assert.fail('Visible unrotated CROP image must not clone'); },
    remove() { assert.fail('Must never remove source node'); },
  };
  const gradFill = [{
    type: 'GRADIENT_LINEAR',
    gradientTransform: [[0, 1, 0], [-1, 0, 1]],
    gradientStops: [
      { position: 0, color: { r: 0.7, g: 0.1, b: 0.1, a: 1 } },
      { position: 1, color: { r: 0.9, g: 0.2, b: 0.2, a: 1 } },
    ],
  }];
  const solidFill = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 }, opacity: 0.5 }];
  const font = { family: 'Example Sans', style: 'Bold' };
  const bigNumber = {
    id: '1:78', name: '2.00X示意图', type: 'TEXT', width: 483, height: 198,
    relativeTransform: [[1, 0, 628], [0, 1, 232]], absoluteTransform: [[1, 0, 628], [0, 1, 232]],
    characters: '\n2.00X示意图', textAlignHorizontal: 'CENTER', textAlignVertical: 'CENTER', textAutoResize: 'WIDTH_AND_HEIGHT',
    getStyledTextSegments: () => [
      { start: 0, end: 1, fontName: font, fontSize: 100, fills: solidFill },
      { start: 1, end: 9, fontName: font, fontSize: 100, fills: gradFill },
    ],
    async exportAsync() { assert.fail('Gradient text with solid leading newline should stay editable text, not rasterize'); },
  };
  const host = {
    currentPage: { selection: [croppedBottle, bigNumber], children: [croppedBottle, bigNumber] },
    createRectangle() { assert.fail('Visible unrotated CROP image must use direct read-only exportAsync, not createRectangle'); },
  };
  const exported = await jsExport(host, undefined, true, undefined, true);
  assert.equal(directExportCalls, 1);
  assert.equal(exported.issues.filter(i => i.severity === 'error').length, 0);
  const textOut = exported.nodes.find(n => n.id === '1:78')!;
  assert.equal(textOut.type, 'text');
  assert.equal(textOut.text?.vAlign, 'center');
  assert.ok(textOut.text?.gradient, 'Whole-layer gradient must be preserved even with a solid leading newline');
});

test('0.1.56 unified baseline model aligns point text by typographic baseline (independent of glyph shape like *, ml vs ml例, 67) and keeps box vAlign', async () => {
  let nextId = 10;
  const doc: any = { id: 1, mode: 'RGB', bitsPerChannel: 8, layers: [], activeLayers: [] };
  const writtenById = new Map<number, any>();
  const addLayer = (name: string, w: number, h: number) => {
    const l: any = {
      id: ++nextId, name, parent: null, layers: [], visible: true,
      boundsNoEffects: { left: 0, top: 0, right: w, bottom: h },
      async move(parent: any) { this.parent = parent; parent.layers.push(this); },
      async translate(dx: number, dy: number) {
        const b = this.boundsNoEffects;
        this.boundsNoEffects = { left: b.left + dx, top: b.top + dy, right: b.right + dx, bottom: b.bottom + dy };
      },
    };
    doc.layers.push(l);
    return l;
  };
  doc.createLayerGroup = async ({ name }: any) => addLayer(name, 0, 0);
  doc.createTextLayer = async ({ name, position }: any) => {
    const l = addLayer(name, 300, 48);
    l.boundsNoEffects = { left: position.x, top: position.y, right: position.x + 300, bottom: position.y + 48 };
    return l;
  };
  const host: any = {
    app: { documents: [doc], activeDocument: doc, fonts: [{ family: 'Example Sans', style: 'Regular', postScriptName: 'ExampleSans-Regular' }], SolidColor: class { rgb: any = {}; } },
    constants: { ElementPlacement: { PLACEINSIDE: 'inside', PLACEBEFORE: 'before' } },
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        if (d._obj === 'set' && d.to?._obj === 'textLayer') writtenById.set(d._target[0]._id, d.to);
        return {};
      }),
    },
    core: { executeAsModal: async (fn: any) => fn({}) },
    imaging: {},
  };
  const runStyle = { family: 'Example Sans', style: 'Regular', postScriptName: 'ExampleSans-Regular', size: 58, color: { r: 0, g: 0, b: 0, a: 1 }, tracking: 0, leading: null, underline: false, strike: false };
  const payload = pkg([node({
    id: 'grp', name: '海报', type: 'group', paths: undefined, fills: [], transform: [1, 0, 0, 1, 0, 0],
    children: [
      node({ id: '1:76', name: '示例排版与基线图', type: 'text', paths: undefined, width: 464, height: 117, transform: [1, 0, 0, 1, 100, 233],
        text: { characters: '示例排版与基线图', align: 'center', mode: 'point', layout: 'auto-width', runs: [{ from: 0, to: 8, style: runStyle }] } }),
      node({ id: '1:77', name: '上标2', type: 'text', paths: undefined, width: 7, height: 18, transform: [1, 0, 0, 1, 562, 262],
        text: { characters: '2', align: 'left', mode: 'point', layout: 'auto-width', runs: [{ from: 0, to: 1, style: { ...runStyle, size: 12 } }] } }),
      node({ id: '40:69', name: 'ml例', type: 'text', paths: undefined, width: 288, height: 151, transform: [1, 0, 0, 1, 584, 45.4],
        text: { characters: 'ml例', align: 'center', mode: 'point', layout: 'auto-width', runs: [{ from: 0, to: 3, style: { ...runStyle, size: 130.3 } }] } }),
      node({ id: '40:74', name: 'ml', type: 'text', paths: undefined, width: 158, height: 151, transform: [1, 0, 0, 1, 1109, 45.4],
        text: { characters: 'ml', align: 'center', mode: 'point', layout: 'auto-width', runs: [{ from: 0, to: 2, style: { ...runStyle, size: 130.3 } }] } }),
      node({ id: '40:72', name: '星号', type: 'text', paths: undefined, width: 26, height: 151, transform: [1, 0, 0, 1, 1272.8, 9.4],
        text: { characters: '*', align: 'center', mode: 'point', layout: 'auto-width', runs: [{ from: 0, to: 1, style: { ...runStyle, size: 54 } }] } }),
      node({ id: 'vbox', name: '垂直居中框', type: 'text', paths: undefined, width: 400, height: 100, transform: [1, 0, 0, 1, 50, 700],
        text: { characters: '示例副标题', align: 'center', vAlign: 'center', mode: 'box', layout: 'fixed', runs: [{ from: 0, to: 5, style: { ...runStyle, size: 48 } }] } }),
    ],
  })]);
  await psImport(host, payload, undefined, { autoFallback: true });
  const trOf = (name: string) => writtenById.get(doc.layers.find((l: any) => l.name === name).id).transform;
  // 示例排版: tx = 100 + 232 = 332, ty = 233 + 117/2 + 0.38*58 = 313.54
  assert.equal(trOf('示例排版与基线图').tx, 332);
  assert.ok(Math.abs(trOf('示例排版与基线图').ty - 313.54) < 0.01);
  // 上标2: tx = 562, ty = 262 + 18/2 + 0.38*12 = 275.56
  assert.equal(trOf('上标2').tx, 562);
  assert.ok(Math.abs(trOf('上标2').ty - 275.56) < 0.01);
  // ml例 and ml share the EXACT same baseline ty = 45.4 + 75.5 + 0.38*130.3 = 170.414!
  assert.ok(Math.abs(trOf('ml例').ty - trOf('ml').ty) < 1e-9);
  assert.ok(Math.abs(trOf('ml').ty - 170.414) < 0.01);
  // 星号 (*): ty = 9.4 + 75.5 + 0.38*54 = 105.42 (PS draws * ~43px above baseline -> y≈62, not pushed down to middle!)
  assert.ok(Math.abs(trOf('星号').ty - 105.42) < 0.01);
  // vbox centered vertically in 100px box -> y = 700 + (100-48)/2 = 726
  assert.equal(doc.layers.find((l: any) => l.name === '垂直居中框').boundsNoEffects.top, 726);
});

test('0.1.51 mixed-font text with leading space/newline and paragraphSpacing stays native editable text and aligns below empty top line in PS', async () => {
  const { readTextDescriptor } = await import('../src/photoshop/adapter');
  const gotham = { family: 'Gotham', style: 'Bold' };
  const shs = { family: 'SourceHanSansCN', style: 'Bold' };
  const red = [{ type: 'SOLID', color: { r: 0.82, g: 0.14, b: 0.16 } }];
  const bigNumber = {
    id: '1:78', name: '2.00X示意图', type: 'TEXT', width: 483, height: 198,
    relativeTransform: [[1, 0, 0], [0, 1, 232]],
    absoluteTransform: [[1, 0, 0], [0, 1, 232]],
    absoluteRenderBounds: { x: 0, y: 232, width: 485.2, height: 201.6 },
    characters: ' \n2.00X示意图',
    textAlignHorizontal: 'CENTER',
    textAutoResize: 'WIDTH_AND_HEIGHT',
    paragraphSpacing: 16,
    paragraphIndent: 4,
    getStyledTextSegments: () => [
      { start: 0, end: 2, fontName: gotham, fontSize: 100, fills: red },
      { start: 2, end: 7, fontName: gotham, fontSize: 100, fills: red },
      { start: 7, end: 10, fontName: shs, fontSize: 100, fills: red },
    ],
    async exportAsync() { assert.fail('Mixed-font text with paragraphSpacing must stay editable text, not rasterize to PNG'); },
  };
  const exported = decodePackage(encodePackage(await jsExport({ currentPage: { selection: [bigNumber], children: [bigNumber] } }, undefined, true, undefined, true)));
  assert.equal(exported.issues.filter(i => i.severity === 'error').length, 0);
  assert.equal(exported.issues.some(i => i.code === 'RASTERIZED'), false);
  const textNode = exported.nodes[0];
  assert.equal(textNode.type, 'text');
  assert.equal(textNode.text?.paragraphSpacing, 16);
  assert.equal(textNode.text?.paragraphIndent, 4);
  assert.deepEqual(textNode.text?.runs.map(r => r.style.family), ['Gotham', 'Gotham', 'SourceHanSansCN']);

  // Import into Photoshop -> verifies spaceAfter/firstLineIndent written AND vertical placement accounts for empty top line!
  let writtenDesc: any;
  const layer: any = {
    id: 55, name: '2.00X示意图', parent: null, visible: true,
    boundsNoEffects: { left: 0, top: 232, right: 485, bottom: 232 + 94 },
    async translate(dx: number, dy: number) {
      const b = this.boundsNoEffects;
      this.boundsNoEffects = { left: b.left + dx, top: b.top + dy, right: b.right + dx, bottom: b.bottom + dy };
    },
  };
  const doc: any = { id: 1, mode: 'RGB', bitsPerChannel: 8, layers: [], activeLayers: [], createTextLayer: async () => layer };
  const psHost: any = {
    app: {
      documents: [doc], activeDocument: doc,
      fonts: [
        { family: 'Gotham', style: 'Bold', postScriptName: 'Gotham-Bold' },
        { family: 'SourceHanSansCN', style: 'Bold', postScriptName: 'SourceHanSansCN-Bold' },
      ],
      SolidColor: class { rgb: any = {}; },
    },
    constants: { ElementPlacement: { PLACEINSIDE: 'inside', PLACEBEFORE: 'before' } },
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        if (d._obj === 'set' && d.to?._obj === 'textLayer') writtenDesc = d.to;
        return {};
      }),
    },
    core: { executeAsModal: async (fn: any) => fn({}) },
    imaging: {},
  };
  await psImport(psHost, exported, undefined, { autoFallback: true });
  assert.equal(writtenDesc.paragraphStyleRange[0].paragraphStyle.spaceAfter._value, 16);
  assert.equal(writtenDesc.paragraphStyleRange[0].paragraphStyle.firstLineIndent._value, 4);
  assert.deepEqual(writtenDesc.textStyleRange.map((r: any) => r.textStyle.fontPostScriptName), ['Gotham-Bold', 'SourceHanSansCN-Bold']);
  // Line 1 baseline anchor in PS: 232 + (198/2)/2 + 0.38*100 = 232 + 49.5 + 38 = 319.5 (matches real PS 321!)
  assert.ok(Math.abs(writtenDesc.transform.ty - 319.5) < 0.1, `Expected ~319.5, got ${writtenDesc.transform.ty}`);

  // Roundtrip PS -> jsDesign preserves paragraphSpacing & paragraphIndent too.
  const back = readTextDescriptor({ textKey: writtenDesc }, node({ type: 'text' }), { width: 1200, height: 1200, resolution: 72 });
  assert.equal(back.paragraphSpacing, 16);
  assert.equal(back.paragraphIndent, 4);
});

test('0.1.52 hardening: coalesces per-char runs for PS kerning, ignores non-inset renderBounds trap, and safely falls back if PS rejects paragraph extras', async () => {
  const { textDescriptor } = await import('../src/photoshop/descriptors');
  const gotham = { family: 'Gotham', style: 'Bold', postScriptName: 'Gotham-Bold', size: 100, color: { r: 0.8, g: 0.1, b: 0.1, a: 1 }, tracking: 0, leading: null, underline: false, strike: false };
  const shs = { ...gotham, family: 'SourceHanSansCN', postScriptName: 'SourceHanSansCN-Bold' };
  const perCharRuns = [
    ...[0, 1, 2, 3, 4].map(i => ({ from: i, to: i + 1, style: gotham })),
    ...[5, 6, 7].map(i => ({ from: i, to: i + 1, style: shs })),
  ];
  const desc = textDescriptor({ characters: '2.00X示意图', align: 'center', mode: 'point', runs: perCharRuns }, [1, 0, 0, 1, 0, 0], 483, 198, new Map());
  assert.deepEqual(desc.textStyleRange.map((r: any) => [r.from, r.to, r.textStyle.fontPostScriptName]), [
    [0, 5, 'Gotham-Bold'],
    [5, 8, 'SourceHanSansCN-Bold'],
  ]);

  // jsDesign renderBounds that is taller/wider than worldBox (union of layout box + overhang) must NOT be mistaken for tight glyph sourceBounds!
  const overhangText = {
    id: 'overhang', name: '大字', type: 'TEXT', width: 483, height: 198,
    relativeTransform: [[1, 0, 0], [0, 1, 232]], absoluteTransform: [[1, 0, 0], [0, 1, 232]],
    absoluteRenderBounds: { x: -1.9, y: 232, width: 485.2, height: 201.6 },
    characters: ' 2.00X示意图', textAlignHorizontal: 'CENTER', textAutoResize: 'WIDTH_AND_HEIGHT',
    getStyledTextSegments: () => [{ start: 0, end: 9, fontName: { family: 'Gotham', style: 'Bold' }, fontSize: 100, fills: [{ type: 'SOLID', color: { r: 0.8, g: 0.1, b: 0.1 } }] }],
  };
  const exp = await jsExport({ currentPage: { selection: [overhangText], children: [overhangText] } }, undefined, true, undefined, true);
  assert.equal(exp.nodes[0].text?.sourceBounds, undefined, 'Expanded renderBounds must not overwrite layout-box centering');

  // If a PS host rejects spaceAfter, import retries without paragraph extras and keeps editable text.
  let attempts = 0;
  const layer: any = { id: 9, name: 't', parent: null, visible: true, boundsNoEffects: { left: 0, top: 0, right: 100, bottom: 40 }, translate: async () => {} };
  const doc: any = { id: 1, mode: 'RGB', bitsPerChannel: 8, layers: [], activeLayers: [], createTextLayer: async () => layer };
  const psHost: any = {
    app: { documents: [doc], activeDocument: doc, fonts: [{ family: 'Gotham', style: 'Bold', postScriptName: 'Gotham-Bold' }], SolidColor: class { rgb: any = {}; } },
    constants: {},
    core: { executeAsModal: async (fn: any) => fn({}) },
    imaging: {},
    action: {
      batchPlay: async (ds: any[]) => ds.map(d => {
        if (d._obj === 'set' && d.to?._obj === 'textLayer') {
          attempts++;
          if (d.to.paragraphStyleRange?.[0]?.paragraphStyle?.spaceAfter) return { _obj: 'error', message: 'spaceAfter rejected' };
        }
        return {};
      }),
    },
  };
  const p = pkg([node({ type: 'text', paths: undefined, text: { characters: 'A\nB', align: 'left', mode: 'point', paragraphSpacing: 12, runs: [{ from: 0, to: 3, style: gotham }] } })]);
  const issues = await psImport(psHost, p, undefined, { autoFallback: true });
  assert.equal(attempts, 2);
  assert.ok(issues.some(i => i.code === 'PARAGRAPH_STYLE_APPROXIMATED' && i.severity === 'warning'));
});

test('0.1.56 PS-to-jsDesign inverse baseline model restores exact coordinates for normal, superscript, asterisk, leading-empty-line and fixed-box text', async () => {
  const created: any[] = [];
  const specs: Record<string, { w: number; h: number; rbH: number }> = {
    '示例主标题': { w: 240, h: 53, rbH: 51 },
    '示例排版与基线图': { w: 464, h: 84, rbH: 88.8 },
    '2': { w: 7, h: 18, rbH: 18 },
    '*': { w: 26, h: 151, rbH: 151 },
    ' \n2.00X示意图': { w: 564, h: 112, rbH: 159 },
    '固定框单行': { w: 300, h: 200, rbH: 200 },
  };
  const page: any = { selection: [], absoluteTransform: [[1, 0, 0], [0, 1, 0]], appendChild(n: any) { n.parent = this; } };
  const host: any = {
    currentPage: page, viewport: { scrollAndZoomIntoView() {} },
    listAvailableFontsAsync: async () => [{ family: 'Example Sans', style: 'Regular' }],
    loadFontAsync: async () => {},
    createText() {
      const n: any = {
        width: 10, height: 10, relativeTransform: [[1, 0, 0], [0, 1, 0]],
        set characters(v: string) {
          this._chars = v;
          const s = specs[v];
          if (s) { this.width = s.w; this.height = s.h; this._rbH = s.rbH; }
        },
        get characters() { return this._chars; },
        get absoluteRenderBounds() {
          const x = this.relativeTransform[0][2], y = this.relativeTransform[1][2];
          return { x, y, width: this.width, height: this._rbH ?? this.height };
        },
        resize(w: number, h: number) { this.width = w; this.height = h; }, remove() {},
        setRangeFontName() {}, setRangeFontSize() {}, setRangeFills() {},
        setRangeLetterSpacing() {}, setRangeLineHeight() {}, setRangeTextDecoration() {},
      };
      created.push(n);
      return n;
    },
  };
  const runStyle = { family: 'Example Sans', style: 'Regular', size: 35, color: { r: 0, g: 0, b: 0, a: 1 }, tracking: 0, leading: null, underline: false, strike: false };
  const payload = {
    ...pkg([
      // Sample Photoshop baseline anchors (tx, ty).
      node({ id: 't1', name: '示例主标题', type: 'text', paths: undefined, transform: [1, 0, 0, 1, 870.5, 491],
        text: { characters: '示例主标题', align: 'center', mode: 'point', layout: 'auto-width', sourceBounds: { x: 758, y: 461, width: 224, height: 33 }, runs: [{ from: 0, to: 5, style: runStyle }] } }),
      node({ id: 't2', name: '示例排版', type: 'text', paths: undefined, transform: [1, 0, 0, 1, 870, 313.5],
        text: { characters: '示例排版与基线图', align: 'center', mode: 'point', layout: 'auto-width', sourceBounds: { x: 640, y: 265, width: 460, height: 54 }, runs: [{ from: 0, to: 8, style: { ...runStyle, size: 58, leading: 117 } }] } }),
      node({ id: 't3', name: '上标2', type: 'text', paths: undefined, transform: [1, 0, 0, 1, 1100, 275.5],
        text: { characters: '2', align: 'left', mode: 'point', layout: 'auto-width', sourceBounds: { x: 1100, y: 267, width: 7, height: 9 }, runs: [{ from: 0, to: 1, style: { ...runStyle, size: 12 } }] } }),
      node({ id: 't4', name: '星号', type: 'text', paths: undefined, transform: [1, 0, 0, 1, 1285.8, 105.42],
        text: { characters: '*', align: 'center', mode: 'point', layout: 'auto-width', sourceBounds: { x: 1276, y: 62, width: 19, height: 18 }, runs: [{ from: 0, to: 1, style: { ...runStyle, size: 54 } }] } }),
      node({ id: 't5', name: '2.00X示意图', type: 'text', paths: undefined, transform: [1, 0, 0, 1, 1897, 321],
        text: { characters: ' \n2.00X示意图', align: 'center', mode: 'point', layout: 'auto-width', sourceBounds: { x: 1897, y: 337, width: 560, height: 93 }, runs: [{ from: 0, to: 10, style: { ...runStyle, size: 100 } }] } }),
      node({ id: 't6', name: '固定框单行', type: 'text', paths: undefined, width: 300, height: 200, transform: [1, 0, 0, 1, 50, 900],
        text: { characters: '固定框单行', align: 'left', mode: 'box', layout: 'fixed', sourceBounds: { x: 50, y: 900, width: 120, height: 24 }, runs: [{ from: 0, to: 5, style: { ...runStyle, size: 22 } }] } }),
    ]),
    source: 'photoshop' as const,
  };
  await jsImport(host, payload, undefined, { autoFallback: true });
  const posOf = (name: string) => { const m = created.find(n => n.name === name).relativeTransform; return [m[0][2], m[1][2]]; };
  // 示例主标题: x = 870.5 - 120 = 750.5, y = 491 - (53/2 + 0.38*35) = 451.2 (original 750, 451!)
  assert.ok(Math.abs(posOf('示例主标题')[0] - 750.5) < 0.01);
  assert.ok(Math.abs(posOf('示例主标题')[1] - 451.2) < 0.01);
  // 示例排版: x = 870 - 232 = 638, y = 313.5 - (117/2 + 0.38*58) = 232.96 (original 638, 233!)
  assert.equal(posOf('示例排版')[0], 638);
  assert.ok(Math.abs(posOf('示例排版')[1] - 232.96) < 0.01);
  // 上标2: x = 1100, y = 275.5 - (18/2 + 0.38*12) = 261.94 (original 1100, 262!)
  assert.equal(posOf('上标2')[0], 1100);
  assert.ok(Math.abs(posOf('上标2')[1] - 261.94) < 0.01);
  // 星号: exact inverse of forward baseline -> x = 1272.8, y = 9.4!
  assert.ok(Math.abs(posOf('星号')[0] - 1272.8) < 0.01);
  assert.ok(Math.abs(posOf('星号')[1] - 9.4) < 0.01);
  // Leading empty line uses boxH (112, NOT renderBounds 159) -> 318!
  assert.equal(posOf('2.00X示意图')[1], 318);
  // Fixed tall 200px box keeps near 896..900!
  assert.ok(posOf('固定框单行')[1] > 895 && posOf('固定框单行')[1] <= 900);
});
