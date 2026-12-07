// Stable non-JIT API without v4's module-level BigInt/globalThis requirements.
import { z } from 'zod/v3';

export type Matrix = [number, number, number, number, number, number];
const finite = z.number().finite();
const unit = finite.min(0).max(1);
export const colorSchema = z.object({ r: unit, g: unit, b: unit, a: unit });
export type Color = z.infer<typeof colorSchema>;
const matrixSchema = z.tuple([finite, finite, finite, finite, finite, finite]);
const stopSchema = z.object({ position: unit, color: colorSchema });
const paintSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('solid'), color: colorSchema }),
  z.object({ type: z.literal('gradient'), kind: z.enum(['linear', 'radial', 'angular']), transform: matrixSchema, stops: z.array(stopSchema).min(2).max(128), opacity: unit }),
]);
export type Paint = z.infer<typeof paintSchema>;
export type Gradient = Extract<Paint, {type: 'gradient'}>;
export const shadowSchema=z.object({type:z.enum(['drop-shadow','inner-shadow']),color:colorSchema,offset:z.tuple([finite,finite]),radius:finite.nonnegative().max(100000),spread:finite.nonnegative().max(100000),blendMode:z.string().max(64),visible:z.boolean()});
export type Shadow=z.infer<typeof shadowSchema>;
const textStyleSchema = z.object({
  family: z.string().max(512), style: z.string().max(512), postScriptName: z.string().max(512).optional(),
  size: finite.positive().max(100000), color: colorSchema,
  tracking: finite, leading: finite.positive().nullable(), underline: z.boolean(), strike: z.boolean(),
});
export type TextStyle = z.infer<typeof textStyleSchema>;
const textSchema = z.object({
  characters: z.string().max(1_000_000),
  runs: z.array(z.object({ from: z.number().int().nonnegative(), to: z.number().int().nonnegative(), style: textStyleSchema })).max(50000),
  align: z.enum(['left', 'center', 'right', 'justify']),
  vAlign: z.enum(['top', 'center', 'bottom']).optional(),
  paragraphSpacing: finite.nonnegative().max(100000).optional(),
  paragraphIndent: finite.min(-100000).max(100000).optional(),
  mode: z.enum(['point', 'box']),
  layout: z.enum(['auto-width','auto-height','fixed']).optional(),
  sourceBounds: z.object({x:finite,y:finite,width:finite.nonnegative(),height:finite.nonnegative()}).optional(),
  gradient: paintSchema.options[1].optional(),
});
export type TextData = z.infer<typeof textSchema>;
const pathSchema = z.object({ d: z.string().max(2_000_000), winding: z.enum(['nonzero', 'evenodd']) });
export type VectorPath = z.infer<typeof pathSchema>;
const strokeSchema = z.object({ paint: paintSchema, width: finite.positive().max(100000), align: z.enum(['inside', 'center', 'outside']), cap: z.enum(['butt', 'round', 'square']), join: z.enum(['miter', 'round', 'bevel']), dash: z.array(finite.nonnegative()).max(64) });
export type Stroke = z.infer<typeof strokeSchema>;
const sourceCompletenessSchema=z.enum(['complete','partial','unknown']);
export type SourceCompleteness=z.infer<typeof sourceCompletenessSchema>;
const sourceProvenanceSchema=z.object({
  scope:z.enum(['whole-artboard','selection']),
  completeness:sourceCompletenessSchema,
});
export type SourceProvenance=z.infer<typeof sourceProvenanceSchema>;
export interface BridgeNode {
  id: string;
  name: string;
  type: 'frame' | 'group' | 'text' | 'vector' | 'image';
  width: number;
  height: number;
  transform: Matrix;
  visible: boolean;
  opacity: number;
  blendMode: string;
  children: BridgeNode[];
  fills: Paint[];
  paths?: VectorPath[];
  stroke?: Stroke;
  text?: TextData;
  asset?: string;
  clipsContent?: boolean;
  isMask?: boolean;
  bridgeId?: string;
  sourceProvenance?: SourceProvenance;
  effects?: Shadow[];
}
export const nodeSchema: z.ZodType<BridgeNode> = z.lazy(() => z.object({
  id: z.string().max(512), name: z.string().max(4096),
  type: z.enum(['frame', 'group', 'text', 'vector', 'image']),
  width: finite.positive().max(1_000_000), height: finite.positive().max(1_000_000),
  transform: matrixSchema, visible: z.boolean(), opacity: unit,
  blendMode: z.string().max(64), children: z.array(nodeSchema).max(20000), fills: z.array(paintSchema).max(32),
  paths: z.array(pathSchema).max(20000).optional(), stroke: strokeSchema.optional(),
  effects:z.array(shadowSchema).max(16).optional(),
  text: textSchema.optional(), asset: z.string().max(512).optional(),
  clipsContent: z.boolean().optional(), isMask: z.boolean().optional(), bridgeId: z.string().max(512).optional(),
  sourceProvenance:sourceProvenanceSchema.optional(),
}));
export const assetSchema = z.object({ mime: z.enum(['image/png', 'image/jpeg']), data: z.string().max(100_000_000), width: z.number().int().positive().max(32768), height: z.number().int().positive().max(32768) });
export type Asset = z.infer<typeof assetSchema>;
export interface Issue { severity: 'error' | 'warning'; code: string; nodeId: string; nodeName: string; message: string }
export const issueSchema = z.object({ severity: z.enum(['error', 'warning']), code: z.string().max(128), nodeId: z.string().max(512), nodeName: z.string().max(4096), message: z.string().max(4096) });
export const packageSchema = z.object({
  format: z.literal('relay-design-bridge'), version: z.union([z.literal(1),z.literal(2),z.literal(3)]), source: z.enum(['jsdesign', 'photoshop']),
  createdAt: z.string().max(64), nodes: z.array(nodeSchema).min(1).max(20000),
  assets: z.record(z.string().max(512), assetSchema), issues: z.array(issueSchema).max(50000),
  sourceCanvases: z.array(z.object({
    id:z.string().min(1).max(512),name:z.string().max(4096),left:finite,top:finite,
    width:finite.positive().max(1_000_000),height:finite.positive().max(1_000_000),
    nodeIds:z.array(z.string().max(512)).min(1).max(10000),
    bridgeId:z.string().max(512).optional(),
    completeness:sourceCompletenessSchema.optional(),
  })).max(10000).optional(),
});
export type BridgePackage = z.infer<typeof packageSchema>;
export const BLACK: Color = { r: 0, g: 0, b: 0, a: 1 };
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
export function walk(nodes: BridgeNode[], visit: (node: BridgeNode, parent?: BridgeNode) => void, parent?: BridgeNode) {
  for (const node of nodes) { visit(node, parent); walk(node.children, visit, node); }
}
export function countNodes(nodes: BridgeNode[]) { let n = 0; walk(nodes, () => n++); return n; }
export function issue(node: Pick<BridgeNode, 'id' | 'name'>, code: string, message: string, severity: Issue['severity'] = 'error'): Issue {
  return { severity, code, nodeId: node.id, nodeName: node.name, message };
}
