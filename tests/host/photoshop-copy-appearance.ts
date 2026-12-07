// Bundle this entry as a .psjs and run it in Photoshop. It uses only disposable synthetic documents.
import { batch, exportSelection } from '../../src/photoshop/adapter';
import type { BridgeNode, BridgePackage } from '../../src/shared/model';
import { readAsset } from '../../src/shared/pixels';
import { OperationCancelled } from '../../src/shared/protocol';

declare function require(name: string): any;
declare const __PS_BRIDGE_HOST_REPORT__: string | undefined;
const ps = require('photoshop');
const {app, core, imaging, constants} = ps;
const profile = 'sRGB IEC61966-2.1';
const size = 96;
const transparent = [0, 0, 0, 0];
type Point = [number, number];
const list = (c: any): any[] => Array.from({length: c?.length ?? 0}, (_, i) => c[i]);
const openIds = () => list(app.documents).map(doc => doc.id).sort((a, b) => a - b);
const activeId = () => app.documents.length ? app.activeDocument.id : null;
const initialIds = openIds(), initialActive = activeId();
const fixtures = new Set<number>();
const modal = (fn: () => Promise<void>) => core.executeAsModal(fn, {commandName: 'Ps Bridge copy appearance regression'});
const commands = (actions: any[]) => batch(ps, actions.map(action => ({...action, _options: {dialogOptions: 'dontDisplay'}})));
const pxValue = (v: any) => v?._value ?? v;
const percent = (_value: number) => ({_unit: 'percentUnit', _value});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function equal(actual: unknown, expected: unknown, message: string) {
  assert(JSON.stringify(actual) === JSON.stringify(expected),
    `${message}. Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
}
function closeColor(actual: number[], expected: number[], message: string, tolerance = 3) {
  // RGB values under fully transparent pixels are immaterial.
  const channels = expected[3] === 0 ? [3] : [0, 1, 2, 3];
  assert(channels.every(i => Math.abs(actual[i] - expected[i]) <= tolerance),
    `${message}. Expected ${expected}, got ${actual}.`);
}
function fixtureOnly(doc: any) {
  assert(fixtures.has(doc.id) && activeId() === doc.id && !initialIds.includes(doc.id), 'Expected an active synthetic fixture document');
}
async function withFixture(name: string, run: (doc: any) => Promise<void>) {
  let doc: any;
  const previous = activeId();
  try {
    await modal(async () => {
      doc = await app.createDocument({
        name: `Ps Bridge test · ${name}`, width: size, height: size, resolution: 72,
        mode: constants.NewDocumentMode.RGB, depth: 8, fill: constants.DocumentFill.TRANSPARENT, profile,
      });
      assert(!initialIds.includes(doc.id) && !fixtures.has(doc.id), 'Fixture has a fresh document ID');
      fixtures.add(doc.id);
    });
    fixtureOnly(doc);
    await run(doc);
  } finally {
    if (doc && fixtures.has(doc.id)) await modal(async () => {
      const live = list(app.documents).find(candidate => candidate.id === doc.id);
      if (live) await live.closeWithoutSaving();
      const prior = list(app.documents).find(candidate => candidate.id === previous);
      if (prior && activeId() !== previous) app.activeDocument = prior;
    });
  }
}
async function select(doc: any, ...ids: number[]) {
  fixtureOnly(doc);
  await commands(ids.map((id, i) => ({
    _obj: 'select', _target: [{_ref: 'layer', _id: id}, {_ref: 'document', _id: doc.id}], makeVisible: false,
    ...(i ? {selectionModifier: {_enum: 'selectionModifierType', _value: 'addToSelection'}} : {}),
  })));
}
async function layerDescriptor(doc: any, id: number) {
  fixtureOnly(doc);
  return (await commands([{_obj: 'get', _target: [{_ref: 'layer', _id: id}, {_ref: 'document', _id: doc.id}]}]))[0];
}
async function paint(doc: any, name: string, data: Uint8Array, width: number, height: number, [left, top]: Point) {
  fixtureOnly(doc);
  const first = doc.layers.length === 1 ? doc.layers[0] : undefined;
  const b = first?.boundsNoEffects;
  const layer = b && b.right === b.left && b.bottom === b.top ? first : await doc.createLayer({name});
  layer.name = name;
  const imageData = await imaging.createImageDataFromBuffer(data, {width, height, components: 4, chunky: true, colorSpace: 'RGB', colorProfile: profile});
  try {await imaging.putPixels({documentID: doc.id, layerID: layer.id, imageData, replace: true, targetBounds: {left, top}});}
  finally {imageData.dispose();}
  return layer;
}
async function readPixel(doc: any, [x, y]: Point): Promise<number[]> {
  let result: any;
  try {
    result = await imaging.getPixels({documentID: doc.id, sourceBounds: {left: x, top: y, right: x + 1, bottom: y + 1},
      colorSpace: 'RGB', colorProfile: profile, componentSize: 8, applyAlpha: false});
    const {imageData, sourceBounds} = result;
    if (sourceBounds.left > x || sourceBounds.top > y || sourceBounds.right <= x || sourceBounds.bottom <= y) return transparent;
    equal([imageData.width, imageData.height], [1, 1], 'Single source sample');
    const rgba = Array.from(await imageData.getData({chunky: true})) as number[];
    return imageData.components === 3 ? [...rgba, 255] : rgba;
  } catch (error) {
    if (/invalid empty image region|no pixels/i.test(String(error))) return transparent;
    throw error;
  } finally {result?.imageData?.dispose();}
}
async function readSamples(doc: any, points: Point[]) {
  const samples: number[][] = [];
  for (const p of points) samples.push(await readPixel(doc, p));
  return samples;
}
async function snapshot(doc: any, points: Point[]) {
  fixtureOnly(doc);
  const history = list(doc.historyStates).map(state => [state.id, state.name]), activeHistory = doc.activeHistoryState.id;
  assert(typeof doc.saved === 'boolean' && history.length > 0 && typeof activeHistory === 'number', 'Fixture history and dirty state are observable');
  return {
    active: activeId(), documents: openIds(), selected: list(doc.activeLayers).map(layer => layer.id),
    saved: doc.saved, history, activeHistory,
    layers: list(doc.layers).map(layer => [layer.id, layer.kind, layer.name, layer.visible, layer.opacity]),
    pixels: await readSamples(doc, points),
  };
}
function observeExport(doc: any) {
  const before = openIds();
  const copies = new Set<number>();
  const observe = () => {
    for (const candidate of list(app.documents)) {
      if (!before.includes(candidate.id) && candidate.title === 'Ps Bridge · 临时栅格化') {
        assert(!initialIds.includes(candidate.id) && candidate.id !== doc.id, 'Adapter temporary document has a fresh ID');
        fixtures.add(candidate.id);
        copies.add(candidate.id);
      }
    }
  };
  let pixelReads = 0;
  const host = {
    app, core, constants,
    action: {async batchPlay(commands: any[], options: any) {
      observe();
      return ps.action.batchPlay(commands, options);
    }},
    imaging: new Proxy(imaging, {get(target, key) {
      const method = Reflect.get(target, key, target);
      if (key !== 'getPixels') return typeof method === 'function' ? method.bind(target) : method;
      return async (options: any) => {observe();pixelReads++;return method.call(target, options);};
    }}),
  };
  return {host, counts: () => [copies.size, pixelReads]};
}
function imageData(pkg: BridgePackage, node: BridgeNode) {
  assert(node.type === 'image' && node.asset && pkg.assets[node.asset], 'Expected an exported PNG');
  const asset = pkg.assets[node.asset];
  equal([asset.mime, asset.width, asset.height, node.opacity, node.blendMode], ['image/png', node.width, node.height, 1, 'NORMAL'], 'Raster dimensions and blend');
  equal(node.transform.slice(0, 4), [1, 0, 0, 1], 'Raster transform preserves native origin');
  const bytes = readAsset(asset);
  const sample = ([x, y]: Point) => {
    const col = x - node.transform[4], row = y - node.transform[5];
    if (col < 0 || row < 0 || col >= asset.width || row >= asset.height) return transparent;
    const start = (row * asset.width + col) * 4;
    return Array.from(bytes.subarray(start, start + 4));
  };
  return {asset, bytes, sample};
}

async function colorEdge(doc: any) {
  const background = [26, 80, 201, 255], foreground = [162, 103, 43], alpha = [255, 128, 48, 0];
  const points: Point[] = [[6, 7], [10, 7], [14, 7], [18, 7], [3, 7], [36, 7]];
  const drawBackground = (target: any) => paint(target, 'Blue backdrop', Uint8Array.from({length: 26 * 14 * 4}, (_, i) => background[i % 4]), 26, 14, [2, 2]);
  let top: any;
  await modal(async () => {
    await drawBackground(doc);
    const pixels = Uint8Array.from({length: 16 * 10 * 4}, (_, i) =>
      i % 4 < 3 ? foreground[i % 4] : alpha[Math.floor((Math.floor(i / 4) % 16) / 4)]);
    top = await paint(doc, 'Color overlay', pixels, 16, 10, [5, 5]);
    await select(doc, top.id);
    await commands([{
      _obj: 'set', _target: [{_property: 'layerEffects'}, {_ref: 'layer', _id: top.id}],
      to: {_obj: 'layerEffects', scale: percent(100), solidFill: {
        _obj: 'solidFill', enabled: true, present: true, showInDialog: true,
        mode: {_enum: 'blendMode', _value: 'color'}, opacity: percent(100),
        color: {_obj: 'RGBColor', red: 223, grain: 51, blue: 147},
      }},
    }]);
    const d = await layerDescriptor(doc, top.id), fx = d.layerEffects;
    const style = fx?.solidFillMulti?.find((entry: any) => entry.enabled) ?? fx?.solidFill;
    assert(style?.enabled === true && pxValue(style.mode) === 'color' && d.layerFXVisible !== false, 'Fixture contains a native Color overlay');
  });
  const original = await snapshot(doc, points);
  closeColor(original.pixels[3], background, 'Transparent edge leaves backdrop visible');
  assert(Math.abs(original.pixels[0][0] - original.pixels[2][0]) > 15, 'Fractional edge varies from opaque paint');
  const probe = observeExport(doc);
  const pkg = await exportSelection(probe.host, undefined, undefined, undefined, async () => {throw new Error('Standalone Color overlay requested confirmation');});
  equal(pkg.issues.filter(i => i.severity === 'error'), [], 'Color overlay exports without blockers');
  equal(pkg.nodes.map(node => node.id), [String(top.id)], 'Backdrop remains outside the export');
  assert(probe.counts()[0] > 0, 'Photoshop rendered Color overlay in a separate document');
  const node = pkg.nodes[0], {asset, bytes, sample} = imageData(pkg, node);
  alpha.forEach((value, index) => assert(Math.abs(sample(points[index])[3] - value) <= 3, `PNG keeps fractional coverage at ${points[index]}`));
  closeColor(sample(points[4]), transparent, 'PNG omits the backdrop');
  await withFixture('Color recomposition', async target => {
    await modal(async () => {
      await drawBackground(target);
      await paint(target, 'Exported PNG', bytes, asset.width, asset.height, [node.transform[4], node.transform[5]]);
    });
    (await readSamples(target, points)).forEach((color, i) => closeColor(color, original.pixels[i], `Photoshop recomposition at ${points[i]}`, 4));
  });
  equal(await snapshot(doc, points), original, 'Color overlay source and its selection remain intact');
}

async function scaledText(doc: any) {
  let scaled: any, ordinary: any;
  await modal(async () => {
    fixtureOnly(doc);
    const create = async (name: string, x: number) => {
      const color = new app.SolidColor();
      [color.rgb.red, color.rgb.green, color.rgb.blue] = [182, 67, 122];
      const layer = await doc.createTextLayer({contents: 'H', fontSize: 20, position: {x, y: 35}, textColor: color});
      layer.name = name;
      return layer;
    };
    scaled = await create('105% vertical text', 6);
    scaled.textItem.characterStyle.verticalScale = 105;
    ordinary = await create('Editable text', 48);
    await select(doc, scaled.id, ordinary.id);
  });
  const d = await layerDescriptor(doc, scaled.id);
  const scale = pxValue(d.textKey?.textStyleRange?.[0]?.textStyle?.verticalScale);
  assert(Math.abs(scale - 105) < .01, 'Photoshop descriptor contains approximately 105% character height');
  const b = scaled.boundsNoEffects;
  let glyph: Point | undefined;
  for (let y = Math.floor(b.top); y < b.bottom && !glyph; y++) {
    for (let x = Math.floor(b.left); x < b.right; x++) {
      if ((await readPixel(doc, [x, y]))[3] === 255) {glyph = [x, y];break;}
    }
  }
  assert(glyph, 'Found opaque ink in the scaled text');
  const before = await snapshot(doc, [glyph]);
  for (const accepted of [false, true]) {
    const probe = observeExport(doc);
    let prompts = 0;
    try {
      const pkg = await exportSelection(probe.host, undefined, undefined, undefined, async issues => {
        prompts++;
        equal(probe.counts(), [0, 0], 'Confirmation precedes duplicate and pixel reads');
        equal(issues.map(issue => issue.nodeId), [String(scaled.id)], 'Confirmation names only scaled text');
        return accepted;
      });
      assert(accepted, 'Declining confirmation unexpectedly produced output');
      equal(pkg.issues.filter(i => i.severity === 'error'), [], 'Confirmed text exports without blockers');
      equal(pkg.nodes.length, 2, 'Both selected text layers are represented');
      const node = pkg.nodes.find(n => n.id === String(scaled.id))!;
      const liveText = pkg.nodes.find(n => n.id === String(ordinary.id));
      assert(liveText?.type === 'text' && liveText.text?.characters === 'H', 'Ordinary text remains editable');
      closeColor(imageData(pkg, node).sample(glyph), before.pixels[0], 'PNG keeps scaled text appearance');
    } catch (error) {
      if (accepted || !(error instanceof OperationCancelled)) throw error;
      equal(probe.counts(), [0, 0], 'Declining confirmation avoids all rendering');
    }
    equal(prompts, 1, 'One confirmation for the mixed text selection');
    equal(await snapshot(doc, [glyph]), before, 'Text source and its selection remain intact');
  }
  assert(scaled.kind === 'text' && Math.abs(scaled.textItem.characterStyle.verticalScale - 105) < .01, 'Original scaled text is still editable');
}

const outcomes: {name: string; ok: boolean; error?: string}[] = [];
for (const [name, run] of [['Color overlay edges', colorEdge], ['105% text and confirmation', scaledText]] as const) {
  try {await withFixture(name, run);outcomes.push({name, ok: true});}
  catch (error) {outcomes.push({name, ok: false, error: String(error)});}
}
try {
  const leaked = list(app.documents).filter(doc => fixtures.has(doc.id) && !initialIds.includes(doc.id));
  if (leaked.length || activeId() !== initialActive) await modal(async () => {
    for (const doc of leaked) await doc.closeWithoutSaving();
    const prior = list(app.documents).find(doc => doc.id === initialActive);
    if (prior && activeId() !== initialActive) app.activeDocument = prior;
  });
  equal(openIds(), initialIds, 'Initial documents restored');
  equal(activeId(), initialActive, 'Initial active document restored');
  equal(leaked.length, 0, 'Export left no fixture documents open');
  outcomes.push({name: 'Document cleanup', ok: true});
} catch (error) {outcomes.push({name: 'Document cleanup', ok: false, error: String(error)});}
const failures = outcomes.filter(result => !result.ok);
const report = JSON.stringify({hostVersion: app.version, passed: outcomes.length - failures.length, total: outcomes.length, outcomes}, null, 2);
console.log('Ps Bridge copy appearance regression', report);
if (typeof __PS_BRIDGE_HOST_REPORT__ === 'string') {
  const fs = require('fs'), path = __PS_BRIDGE_HOST_REPORT__;
  try {fs.writeFileSync('file:' + path, report, {encoding: 'utf-8'});}
  catch {fs.writeFileSync(path, report, {encoding: 'utf-8'});}
} else {
  await app.showAlert(failures.length
    ? 'Ps Bridge regression failed\n' + failures.map(result => `${result.name} — ${result.error?.slice(0, 180)}`).join('\n')
    : 'Ps Bridge regression passed\nColor overlay edges, 105% text, and document cleanup.');
}
