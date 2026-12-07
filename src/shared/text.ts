import type { TextData } from './model';

// Standard CJK / sans-serif typographic ascender ratio inside the em-square
// (Source Han Sans, PingFang SC, Microsoft YaHei: typoAscender = 880 / 1000).
// In a CSS/Skia line box of height L and font size S, the em-box is vertically
// centered, placing line 1's baseline at: (L - S) / 2 + 0.88 * S = L / 2 + 0.38 * S.
export const BASELINE_ASCENT_RATIO = 0.88;

export function alignFactor(align: TextData['align']): number {
  return align === 'center' ? 0.5 : align === 'right' ? 1 : 0;
}

export function firstLineMetrics(text: TextData, boxHeight: number): { size: number; lineHeight: number } {
  const firstBreak = text.characters.indexOf('\n');
  const firstEnd = firstBreak < 0 ? text.characters.length : Math.max(1, firstBreak);
  let size = 0;
  let explicitLeading = 0;
  for (const r of text.runs) {
    if (r.from >= firstEnd) break;
    if (r.to > 0) {
      if (r.style.size > size) size = r.style.size;
      if (r.style.leading !== null && r.style.leading > explicitLeading) explicitLeading = r.style.leading;
    }
  }
  if (!(size > 0)) size = text.runs[0]?.style.size ?? 12;
  const lineCount = firstBreak < 0 ? 1 : text.characters.split('\n').length;
  const lineHeight = lineCount === 1
    ? Math.max(boxHeight > 0 ? boxHeight : size * 1.2, explicitLeading)
    : explicitLeading > 0
      ? explicitLeading
      : boxHeight > 0 ? boxHeight / lineCount : size * 1.2;
  return { size, lineHeight };
}

export function baselineOffsetY(text: TextData, boxHeight: number): number {
  const { size, lineHeight } = firstLineMetrics(text, boxHeight);
  return lineHeight * 0.5 + (BASELINE_ASCENT_RATIO - 0.5) * size;
}

// All bridge text ranges use UTF-16 offsets. CRLF consumes two source code
// units but one canonical newline; the offset map keeps mixed styles aligned.
export function canonicalText(source:string){
  const offsets:number[]=new Array(source.length+1);let characters='';
  for(let i=0;i<source.length;i++){
    offsets[i]=characters.length;
    if(source[i]==='\r'){
      characters+='\n';
      if(source[i+1]==='\n'){offsets[++i]=characters.length;}
    }else characters+=source[i];
  }
  offsets[source.length]=characters.length;
  return {characters,offset:(value:number)=>offsets[Math.max(0,Math.min(source.length,value))]};
}
export function codePointEnd(text:string,start:number):number {
  const c=text.charCodeAt(start);return c>=0xd800&&c<=0xdbff&&start+1<text.length&&text.charCodeAt(start+1)>=0xdc00&&text.charCodeAt(start+1)<=0xdfff?start+2:start+1;
}
