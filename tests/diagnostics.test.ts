import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginOperation, recordStage, finishOperation, failOperation, operationReport, operationDiagnostics,
  operationDiagnosticsWithUi, requestCancel, isOperationCancelled, sanitizeDiagnosticText,
  resetLayoutDiagnostics, recordLayout, layoutDiagnostics, setDiagnosticVersion,
} from '../src/shared/diagnostics';
import { createProgress } from '../src/shared/progress';

test('operation diagnostics thread an id through stages, duration and outcome without design content',()=>{
  const id=beginOperation('photoshop','copy');
  assert.match(id,/^photoshop-copy-/);
  assert.equal(beginOperation('photoshop','copy',id),id); // the host adopts the panel id without resetting stages
  recordStage('host:image',{width:10,height:20,bytes:80,pixels:200,ms:12.345,path:'/Users/example/Desktop/secret.psd',name:'敏感图层名',payload:{text:'设计正文'}});
  finishOperation('success');
  finishOperation('error'); // a late outcome must not overwrite the first one
  const report=operationReport()!;
  assert.equal(report.operationId,id);assert.equal(report.host,'photoshop');assert.equal(report.direction,'copy');
  assert.equal(report.outcome,'success');assert.equal(report.privacy,'no-design-content');assert.ok(report.durationMs!>=0);
  const stage=report.phases.host.stages.find(item=>item.stage==='host:image')!;
  assert.equal(stage.detail!.ms,12.35);assert.equal(stage.detail!.pixels,200);
  assert.equal((stage.detail as any).name,undefined);assert.equal((stage.detail as any).path,undefined);assert.equal((stage.detail as any).payload,undefined);
  const text=operationDiagnostics();
  assert.ok(!text.includes('敏感图层名'));assert.ok(!text.includes('/Users'));assert.ok(!text.includes('设计正文'));
});

test('failure diagnostics redact paths and quoted layer names and keep the error class',()=>{
  beginOperation('jsdesign','paste');
  recordStage('host:create',{nodes:2});
  failOperation(Object.assign(new Error('无法读取“示例私密图层” (/Users/example/Desktop/source.psd)'),{issues:[{severity:'error'}]}));
  const report=operationReport()!;
  assert.equal(report.outcome,'blocked');
  assert.equal(report.error!.name,'Error');
  assert.equal(sanitizeDiagnosticText('无法读取“示例私密图层” (/Users/example/Desktop/source.psd)'),'无法读取“…” (<path>)');
  assert.ok(!operationDiagnostics().includes('示例私密图层'));
  assert.equal(sanitizeDiagnosticText('第一行\n第二行\t  /Volumes/Work/a.psd'),'第一行 第二行 <path>');
});

test('quote redaction covers layer names containing the closing quote and more machine paths',()=>{
  assert.equal(sanitizeDiagnosticText('文字“机密”后续”缺少内容。'),'文字“…”缺少内容。');
  assert.equal(sanitizeDiagnosticText('C:/Users/example/source.psd /root/private /mnt/work/a.psd'),'<path> <path> <path>');
  assert.ok(!sanitizeDiagnosticText('文字“机密”后续”缺少内容。').includes('后续'));
  assert.equal(sanitizeDiagnosticText('见 https://example.com/Users 和 C:\\Work\\a.psd'),'见 https://example.com/Users 和 <path>');
});

test('cancellation tokens are scoped to one operation and cleared by the next begin',()=>{
  const first=beginOperation('jsdesign','paste');
  requestCancel(first);
  assert.equal(isOperationCancelled(first),true);
  assert.equal(isOperationCancelled('someone-else'),false);
  const second=beginOperation('jsdesign','copy');
  assert.equal(isOperationCancelled(second),false);
  assert.equal(isOperationCancelled(first),false);
});

test('a cancel that arrives before the host adopts the panel id is not lost',()=>{
  // The jsDesign UI decodes and encodes before posting to the host, so a cancel
  // can arrive while the host still holds a finished previous operation.
  const previous=beginOperation('jsdesign','copy');finishOperation('success');
  const incoming='jsdesign-paste-early-cancel';
  requestCancel(incoming);
  assert.equal(beginOperation('jsdesign','paste',incoming),incoming);
  assert.equal(isOperationCancelled(incoming),true);
  const next=beginOperation('jsdesign','copy');
  assert.equal(isOperationCancelled(next),false);
  assert.equal(isOperationCancelled(incoming),false);
});

test('reopening a finished operation id clears stale completion fields and stages',()=>{
  const id=beginOperation('photoshop','paste');
  recordStage('host:old-stage',{nodes:9});
  failOperation(new Error('previous failure'));
  assert.equal(operationReport()!.outcome,'error');
  assert.ok(operationReport()!.error);
  beginOperation('photoshop','paste',id);
  const revived=operationReport()!;
  assert.equal(revived.outcome,'running');assert.equal(revived.finishedAt,undefined);assert.equal(revived.error,undefined);
  assert.equal(revived.phases.host.stages.length,0);
  assert.equal(revived.durationMs,undefined);
  finishOperation('success');
});

test('diagnostic reports carry the plugin version without extra design content',()=>{
  setDiagnosticVersion('0.1.13-review');
  beginOperation('jsdesign','copy');finishOperation('success');
  assert.equal(operationReport()!.version,'0.1.13-review');
});

test('the jsDesign UI phase merges under the same operation id and rejects stale or malformed reports',()=>{
  const id=beginOperation('jsdesign','copy');
  recordStage('host:export',{nodes:1,assets:0});
  finishOperation('success');
  const ui=JSON.stringify({kind:'operation',operationId:id,outcome:'success',phases:{host:{startedAt:'2026-10-20T00:00:00.000Z',outcome:'success',durationMs:5,stages:[
    {stage:'ui:encode',at:3,detail:{characters:120,nodes:1,message:'不应出现'}},
    {stage:'ui:clipboard',at:4,detail:{characters:120}},
  ]}}});
  const merged=JSON.parse(operationDiagnosticsWithUi(ui));
  assert.equal(merged.phases.ui.stages.length,2);assert.equal(merged.phases.ui.stages[0].stage,'ui:encode');
  assert.equal(merged.phases.ui.stages[0].detail.message,undefined);assert.equal(merged.phases.ui.stages[0].detail.characters,120);
  const stale=JSON.parse(operationDiagnosticsWithUi(ui.replace(id,'another-operation')));
  assert.equal(stale.uiReportIgnored,'operation-mismatch');
  assert.equal(JSON.parse(operationDiagnosticsWithUi('{not json')).uiReportIgnored,'invalid-json');
});

test('layout diagnostics remain numeric, bounded and separate from operation reports',()=>{
  resetLayoutDiagnostics('photoshop-import');recordLayout({type:'image',sourceSize:[10,20],targetBounds:{x:1,y:2,width:10,height:20}});
  const report=JSON.parse(layoutDiagnostics());
  assert.equal(report.kind,'layout');assert.equal(report.host,'photoshop-import');assert.equal(report.entries.length,1);
});

test('progress throttling keeps the newest message and flushes the final one',async()=>{
  const seen:string[]=[];const progress=createProgress(message=>seen.push(message),25);
  progress.report('第一个');assert.deepEqual(seen,['第一个']);
  progress.report('第二个');progress.report('第三个');assert.deepEqual(seen,['第一个']);
  for(let i=0;i<100&&seen.length<2;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(seen,['第一个','第三个']);
  progress.report('第四个');progress.flush();assert.deepEqual(seen,['第一个','第三个','第四个']);
  const direct:string[]=[];const immediate=createProgress(message=>direct.push(message),1000);
  immediate.report('a');immediate.report('b');assert.deepEqual(direct,['a']);immediate.flush();assert.deepEqual(direct,['a','b']);
});

test('failure diagnostics record sanitized issue codes and counts without messages',()=>{
  beginOperation('photoshop','paste');
  failOperation(Object.assign(new Error('blocked'),{issues:[
    {severity:'error',code:'NESTED_ARTBOARD',message:'layer name must not appear'},
    {severity:'error',code:'NESTED_ARTBOARD',message:'layer name must not appear'},
    {severity:'error',code:'FRAME_OVERFLOW',message:'layer name must not appear'},
    {severity:'warning',code:'TEXT_API_LIMIT',message:'layer name must not appear'},
  ]}));
  const report=operationReport()!;
  assert.deepEqual(report.error!.issues,[
    {code:'NESTED_ARTBOARD',severity:'error',count:2},
    {code:'FRAME_OVERFLOW',severity:'error',count:1},
    {code:'TEXT_API_LIMIT',severity:'warning',count:1},
  ]);
  assert.ok(!operationDiagnostics().includes('layer name must not appear'));
});

test('host error strings and stack frames stay out of copied diagnostics',()=>{
  beginOperation('photoshop','copy');
  const error=new Error('user@example.invalid file.psd');
  error.stack='at sampleLayer (file:///workspace/item.js)';
  error.name='privateDocumentName';
  failOperation(error);
  assert.doesNotMatch(operationDiagnostics(),/example.invalid|file.psd|sampleLayer|workspace|privateDocumentName/);
});

test('layout diagnostics keep hierarchy with report-local identifiers',()=>{
  resetLayoutDiagnostics('jsdesign-export');
  recordLayout({nodeId:'artwork-123',parentId:'board-456'});
  recordLayout({nodeId:'board-456',parentId:null});
  const raw=layoutDiagnostics();
  assert.doesNotMatch(raw,/artwork-123|board-456/);
  const [child,parent]=JSON.parse(raw).entries;
  assert.equal(child.parentId,parent.nodeId);
  assert.notEqual(child.nodeId,parent.nodeId);
  assert.equal(parent.parentId,null);
});
