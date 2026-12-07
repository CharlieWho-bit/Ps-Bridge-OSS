// Two diagnostic surfaces share one module:
// - layout: bounded numeric geometry records used while checking coordinates.
// - operation: one id per user action, threaded through panel/UI/host stages.
// Operation reports are deliberately content free. They never store layer names,
// text characters, paths, pixels or the clipboard payload.

export type DiagnosticValue = string | number | boolean;
export type DiagnosticDetail = Record<string, DiagnosticValue>;
export type OperationOutcome = 'running' | 'success' | 'blocked' | 'error' | 'cancelled' | 'superseded';

export interface DiagnosticStage {
  stage: string;
  at: number;
  detail?: DiagnosticDetail;
}

export interface OperationPhase {
  startedAt: string;
  finishedAt?: string;
  outcome: OperationOutcome;
  durationMs?: number;
  stages: DiagnosticStage[];
}

export interface OperationReport {
  kind: 'operation';
  privacy: 'no-design-content';
  version?: string;
  operationId: string;
  host: string;
  direction: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  outcome: OperationOutcome;
  phases: { host: OperationPhase; ui?: OperationPhase };
  error?: { name: string; message: string; issues?: { code: string; severity: 'error' | 'warning'; count: number }[] };
  uiReportIgnored?: string;
}

interface LocalOperation {
  id: string; host: string; direction: string;
  startedAt: number; startedAtText: string; finishedAt?: number;
  stages: DiagnosticStage[]; outcome: OperationOutcome;
  error?: { name: string; message: string; issues?: { code: string; severity: 'error' | 'warning'; count: number }[] };
}

const STAGE_LIMIT = 400;
// Only measurements may enter a report. Unknown keys are dropped so a caller
// cannot accidentally attach a layer name or text preview to a diagnostic.
const SAFE_DETAIL_KEYS = new Set([
  'ms','selected','roots','nodes','assets','asset_bytes','bytes','pixels','width','height',
  'descriptors','images','text','errors','warnings','available','mapped','unresolved','fonts',
  'requests','count','characters','removed','groups','readback','correction','selection',
  'experimental','issues','decoded','encoded','direction','cancelled','skipped','oldest','newest','created','layers','artboards',
  'autoFallback','fallbacks','codes',
]);
const LAYOUT_LIMIT = 500;
const MESSAGE_LIMIT = 300;
const PATH_PATTERN = /(^|[^A-Za-z0-9])((?:[A-Za-z]:[\\/][^\s"']+)|(?:\/(?:Users|home|root|mnt|var|private|tmp|Volumes|Applications|opt|usr|System|Library|srv|etc|bin|sbin)\/[^\s"',;)]*))/g;

let layoutHost = '';
let layoutEntries: Record<string, unknown>[] = [];
let operation: LocalOperation | undefined;
let operationSerial = 0;
let cancelToken: string | undefined;
let diagnosticVersion = '';

export function setDiagnosticVersion(value: string) {
  if (typeof value === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(value)) diagnosticVersion = value;
}

export function resetLayoutDiagnostics(value: string) {
  layoutHost = value;
  layoutEntries = [];
}
export function recordLayout(entry: Record<string, unknown>) {
  if (layoutEntries.length < LAYOUT_LIMIT) layoutEntries.push(entry);
}
export function layoutDiagnostics() {
  // Preserve parent/child relationships only within this report.
  const ids = new Map<string, string>();
  return JSON.stringify({ host: layoutHost, kind: 'layout', limit: LAYOUT_LIMIT, entries: layoutEntries }, (key, value) => {
    if ((key !== 'nodeId' && key !== 'parentId') || value == null) return value;
    const original = String(value);
    if (!ids.has(original)) ids.set(original, `node-${ids.size + 1}`);
    return ids.get(original);
  }, 2);
}

// Remove machine paths and quoted fragments (usually a layer name or selection
// name) from text that came from a host error. This is intentionally blunt: an
// over-redacted diagnostic is safer than leaking design content or local paths.
export function sanitizeDiagnosticText(value: string, limit = MESSAGE_LIMIT): string {
  let text = String(value == null ? '' : value);
  text = text.replace(PATH_PATTERN, (_match, prefix: string) => `${prefix}<path>`);
  // A layer name can itself contain the closing quote, so redact from the first
  // opening quote to the last closing quote. Redacting only the first pair would
  // leave the rest of the name in the report.
  const openCurly = text.indexOf('“'), closeCurly = text.lastIndexOf('”');
  if (openCurly >= 0) text = text.slice(0, openCurly) + '“…”' + (closeCurly > openCurly ? text.slice(closeCurly + 1) : '');
  const openStraight = text.indexOf('"'), closeStraight = text.lastIndexOf('"');
  if (openStraight >= 0) text = text.slice(0, openStraight) + '"…"' + (closeStraight > openStraight ? text.slice(closeStraight + 1) : '');
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function diagnosticDetail(detail?: Record<string, unknown>): DiagnosticDetail | undefined {
  if (!detail || typeof detail !== 'object') return;
  const result: DiagnosticDetail = {};
  for (const key of Object.keys(detail).slice(0, 24)) {
    if (!SAFE_DETAIL_KEYS.has(key)) continue;
    const value = detail[key];
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = Math.round(value * 100) / 100;
    else if (typeof value === 'boolean') result[key] = value;
    else if (key === 'direction' && (value === 'copy' || value === 'paste')) result[key] = value;
    else if (key === 'codes' && typeof value === 'string' && /^[A-Z0-9_,: ]{1,120}$/.test(value)) result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

function nowText() { return new Date().toISOString(); }

export function beginOperation(host: string, direction: string, id?: string): string {
  if (operation && id && operation.id === id) {
    if (operation.outcome !== 'running') {
      // Reopening a finished id (host adopting a panel id late) starts a new
      // attempt with the same id; previous stages/timing must not leak into it.
      operation.outcome = 'running';
      operation.finishedAt = undefined;
      operation.error = undefined;
      operation.stages = [];
      operation.startedAt = Date.now();
      operation.startedAtText = nowText();
    }
    return operation.id;
  }
  if (operation && operation.outcome === 'running') operation.outcome = 'superseded';
  const generated = !id;
  if (generated) operationSerial++;
  const operationId = id || `${host}-${direction}-${Date.now().toString(36)}-${operationSerial}`;
  operation = { id: operationId, host, direction, startedAt: Date.now(), startedAtText: nowText(), stages: [], outcome: 'running' };
  // A cancel can arrive before the host adopts the panel's id (the jsDesign UI
  // decodes before posting paste-package). Keep a matching early token.
  if (cancelToken !== operationId) cancelToken = undefined;
  return operationId;
}

export function currentOperationId(): string | undefined { return operation && operation.id; }
export function currentOperationOutcome(): OperationOutcome | undefined { return operation && operation.outcome; }
export function isOperationActive(id?: string): boolean {
  return !!operation && operation.outcome === 'running' && (!id || operation.id === id);
}

function elapsed() { return operation ? Math.max(0, Date.now() - operation.startedAt) : 0; }

export function recordStage(stage: string, detail?: Record<string, unknown>) {
  if (!operation || operation.stages.length >= STAGE_LIMIT) return;
  const clean = stage.replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 80);
  if (!clean) return;
  const entry: DiagnosticStage = { stage: clean, at: elapsed() };
  const cleaned = diagnosticDetail(detail);
  if (cleaned) entry.detail = cleaned;
  operation.stages.push(entry);
}

export function finishOperation(outcome: Exclude<OperationOutcome, 'running'>) {
  if (!operation || operation.outcome !== 'running') return;
  operation.outcome = outcome;
  operation.finishedAt = Date.now();
  recordStage(`operation:${outcome}`);
}

export function failOperation(error: unknown) {
  if (!operation) return;
  // Host errors can contain unquoted document text, paths and account identifiers.
  const kind = error instanceof Error ? error.name : 'Error';
  const name = ['ConversionError','TypeError','RangeError','SyntaxError','OperationCancelled'].includes(kind) ? kind : 'Error';
  const counts = new Map<string, { code: string; severity: 'error' | 'warning'; count: number }>();
  const rawIssues = error && typeof error === 'object' ? (error as { issues?: unknown }).issues : undefined;
  if (Array.isArray(rawIssues)) {
    for (const item of rawIssues.slice(0, 1000)) {
      if (!item || typeof item !== 'object') continue;
      const code = typeof (item as { code?: unknown }).code === 'string' ? (item as { code: string }).code.replace(/[^A-Za-z0-9_]/g, '').slice(0, 80) : '';
      const severity = (item as { severity?: unknown }).severity === 'warning' ? 'warning' : (item as { severity?: unknown }).severity === 'error' ? 'error' : undefined;
      if (!code || !severity) continue;
      const key = `${severity}:${code}`;
      const entry = counts.get(key) || { code, severity, count: 0 };
      entry.count++;
      counts.set(key, entry);
    }
  }
  const blocked = Array.isArray(rawIssues);
  operation.error = {
    name,
    message: blocked ? '转换检查未通过。' : '操作失败，请检查最后一个处理阶段。',
    ...(counts.size ? { issues: [...counts.values()].slice(0, 80) } : {}),
  };
  finishOperation(blocked ? 'blocked' : 'error');
}

export function requestCancel(id: string) {
  if (!id) return;
  // While another operation is actually running, a cancel for a different id is
  // not ours to apply. When nothing is running (or the current record is only a
  // finished previous action), remember the early token for the incoming id.
  if (!operation || operation.id === id || operation.outcome !== 'running') cancelToken = id;
}
export function isOperationCancelled(id?: string): boolean {
  return !!cancelToken && (!id || cancelToken === id);
}
export function clearCancelToken() { cancelToken = undefined; }

function phase(value: LocalOperation): OperationPhase {
  return {
    startedAt: value.startedAtText,
    ...(value.finishedAt !== undefined ? { finishedAt: new Date(value.finishedAt).toISOString() } : {}),
    outcome: value.outcome,
    ...(value.finishedAt !== undefined ? { durationMs: Math.max(0, value.finishedAt - value.startedAt) } : {}),
    stages: value.stages.map(stage => ({ stage: stage.stage, at: stage.at, ...(stage.detail ? { detail: { ...stage.detail } } : {}) })),
  };
}

export function operationReport(): OperationReport | undefined {
  if (!operation) return;
  return {
    kind: 'operation',
    privacy: 'no-design-content',
    ...(diagnosticVersion ? { version: diagnosticVersion } : {}),
    operationId: operation.id,
    host: operation.host,
    direction: operation.direction,
    startedAt: operation.startedAtText,
    ...(operation.finishedAt !== undefined ? { finishedAt: new Date(operation.finishedAt).toISOString(), durationMs: Math.max(0, operation.finishedAt - operation.startedAt) } : {}),
    outcome: operation.outcome,
    phases: { host: phase(operation) },
    ...(operation.error ? { error: { ...operation.error } } : {}),
  };
}

export function operationDiagnostics(): string {
  const report = operationReport() || {
    kind: 'operation', privacy: 'no-design-content', ...(diagnosticVersion ? { version: diagnosticVersion } : {}), operationId: 'none', host: layoutHost || 'unknown',
    direction: 'none', startedAt: nowText(), outcome: 'running', phases: { host: { startedAt: nowText(), outcome: 'running', stages: [] } },
  };
  return JSON.stringify(report, null, 2);
}

function importedUiPhase(json: string, operationId: string): { phase?: OperationPhase; ignored?: string; version?: string } {
  if (typeof json !== 'string' || json.length > 200_000) return { ignored: 'too-large' };
  let raw: any;
  try { raw = JSON.parse(json); } catch { return { ignored: 'invalid-json' }; }
  if (!raw || typeof raw !== 'object') return { ignored: 'invalid-json' };
  if (raw.operationId !== operationId) return { ignored: 'operation-mismatch' };
  const source = raw.phases && (raw.phases.host || raw.phases.ui);
  if (!source || !Array.isArray(source.stages)) return { ignored: 'no-stages' };
  const stages: DiagnosticStage[] = [];
  for (const item of source.stages.slice(0, STAGE_LIMIT)) {
    if (!item || typeof item !== 'object' || typeof item.stage !== 'string' || typeof item.at !== 'number' || !Number.isFinite(item.at)) continue;
    const stage = item.stage.replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 80);
    if (!stage) continue;
    const entry: DiagnosticStage = { stage, at: Math.max(0, Math.round(item.at)) };
    const detail = diagnosticDetail(item.detail);
    if (detail) entry.detail = detail;
    stages.push(entry);
  }
  return { phase: {
    startedAt: typeof source.startedAt === 'string' ? sanitizeDiagnosticText(source.startedAt, 40) : nowText(),
    ...(typeof source.finishedAt === 'string' ? { finishedAt: sanitizeDiagnosticText(source.finishedAt, 40) } : {}),
    outcome: ['running', 'success', 'blocked', 'error', 'cancelled', 'superseded'].includes(source.outcome) ? source.outcome : 'running',
    ...(typeof source.durationMs === 'number' && Number.isFinite(source.durationMs) ? { durationMs: Math.max(0, Math.round(source.durationMs)) } : {}),
    stages,
  }, ...(typeof raw.version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(raw.version) ? { version: raw.version } : {}) };
}

// The jsDesign UI is a separate sandbox. It sends its own phase when the user
// asks for a report; the host merges it under the same operation id.
export function operationDiagnosticsWithUi(uiReport?: string): string {
  const report = operationReport();
  if (!report) return operationDiagnostics();
  if (uiReport) {
    const merged = importedUiPhase(uiReport, report.operationId);
    if (merged.phase) {
      report.phases.ui = merged.phase;
      if (!report.version && merged.version) report.version = merged.version;
    } else if (merged.ignored) report.uiReportIgnored = merged.ignored;
  }
  return JSON.stringify(report, null, 2);
}
