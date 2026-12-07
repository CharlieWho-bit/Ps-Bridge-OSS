#!/usr/bin/env node
// Summarize Ps Bridge diagnostic JSON so a failure report can be pasted
// without the long font/layout lists. The original files stay unchanged.
//
// Usage:
//   node scripts/summarize-diagnostics.mjs <file.json> [more.json ...] [--full]
//
// Operation reports are printed in full stage order. Font diagnostics omit the
// available-face list unless --full is passed; layout diagnostics show the
// first 30 entries unless --full is passed.
import { readFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const full = args.includes('--full');
const files = args.filter(name => !name.startsWith('--'));
if (!files.length) {
  console.error('usage: node scripts/summarize-diagnostics.mjs <file.json> [more.json ...] [--full]');
  process.exit(1);
}

const print = (...parts) => console.log(...parts);

for (const file of files) {
  print(`\n## Report ${files.indexOf(file)+1}`);
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    print(`- 无法解析 JSON：${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  if (data && data.kind === 'operation') summarizeOperation(data);
  else if (data && data.kind === 'layout') summarizeLayout(data);
  else if (data && (data.availableCount !== undefined || Array.isArray(data.unresolved))) summarizeFonts(data);
  else print(`- 未知诊断类型；顶层字段：${Object.keys(data || {}).join(', ')}`);
}

function summarizeOperation(op) {
  print(`- 版本：${op.version || '?'}`);
  print(`- operationId：${op.operationId || '?'}`);
  print(`- 宿主/方向：${op.host || '?'} / ${op.direction || '?'}`);
  print(`- 结果：${op.outcome || '?'}${op.durationMs !== undefined ? `（${op.durationMs} ms）` : ''}`);
  print(`- 隐私标记：${op.privacy || '?'}`);
  if (op.uiReportIgnored) print(`- UI 报告被忽略：${op.uiReportIgnored}`);
  if (op.error) print(`- 错误：${op.error.name || 'Error'}: ${op.error.message || ''}`);
  for (const [name, phase] of Object.entries(op.phases || {})) {
    print(`- ${name} 阶段：${phase.outcome || '?'}${phase.durationMs !== undefined ? ` ${phase.durationMs} ms` : ''}，${(phase.stages || []).length} 步`);
    for (const stage of phase.stages || []) {
      print(`  - ${stage.stage} @${stage.at}ms${stage.detail ? ` ${JSON.stringify(stage.detail)}` : ''}`);
    }
  }
}

function summarizeLayout(layout) {
  const entries = layout.entries || [];
  print(`- 类型：布局诊断；宿主：${layout.host || '?'}；条目：${entries.length}/${layout.limit || '?'}`);
  const limit = full ? entries.length : Math.min(entries.length, 30);
  for (let index = 0; index < limit; index++) print(`  - ${JSON.stringify(entries[index])}`);
  if (limit < entries.length) print(`  - …… 省略 ${entries.length - limit} 条；需要全部时加 --full`);
}

function summarizeFonts(diag) {
  print(`- 类型：字体诊断`);
  print(`- 可用字体数：${diag.availableCount !== undefined ? diag.availableCount : '?'}`);
  print(`- 未解决：${JSON.stringify(diag.unresolved || [])}`);
  print(`- 已匹配：${diag.matchedCount ?? diag.matched?.length ?? 0}`);
  if (!diag.available) return;
  if (full && diag.available) print(`- 可用字体列表：${JSON.stringify(diag.available)}`);
  else print(`- 可用字体列表已省略${Array.isArray(diag.available) ? `（${diag.available.length} 项）` : ''}；需要时加 --full`);
}
