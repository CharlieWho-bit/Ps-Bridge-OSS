import { issue, walk, type BridgeNode, type Issue } from './model';
import { ConversionError } from './protocol';
export interface FontName {family:string;style:string;postScriptName?:string}
export interface FontFace {id:string;node:FontName;raws:FontName[];postScriptNames:string[]}
export interface FontRequest {key:string;source:FontName;reason:'missing'|'ambiguous';candidates:string[];suggested?:string;hint?:string}
export interface FontPrompt {requests:FontRequest[];fonts:{id:string;family:string;style:string;postScriptName?:string}[];diagnostics:string}
export interface FontOptions {experimentalStyles?:boolean;autoFallback?:boolean;replaceExisting?:boolean;catalog?:FontFace[];choices?:Record<string,string>;preferences?:Record<string,string>;operationId?:string;shouldCancel?:()=>boolean}
export function nodeFont(font:FontName):{family:string;style:string} {
  const family=font.family.replace(/_family$/,''),prefix=family+'-';
  return {family,style:font.style.startsWith(prefix)?font.style.slice(prefix.length):font.style};
}
const compact=(s:string)=>s.toLowerCase().replace(/[\s_-]/g,'');
// Official localized family names, with the region kept intact. CN and SC are
// different distributions; neither Noto nor arbitrary weights are aliases.
// https://github.com/adobe-fonts/source-han-sans/blob/master/FontMenuNameDB.SUBSET
// https://github.com/adobe-fonts/source-han-serif/blob/master/FontMenuNameDB.SUBSET
const FAMILY_ALIASES:Record<string,string>={
  '苹方简':'pingfangsc',
  '苹方繁':'pingfangtc',
  '苹方港':'pingfanghk',
  '微软雅黑':'microsoftyahei',
  '微软正黑体':'microsoftjhenghei',
  '黑体':'simhei',
  '宋体':'simsun',
  '楷体':'kaiti',
  '仿宋':'fangsong',
  '阿里巴巴普惠体':'alibabapuhuiti',
  '阿里巴巴普惠体20':'alibabapuhuiti20',
  '阿里巴巴普惠体30':'alibabapuhuiti30',
  '阿里妈妈数黑体':'alimamashuheiti',
  '鸿蒙黑体':'harmonyossanssc',
  '冬青黑体简体中文':'hiraginosansgb',
};
function familyAlias(family:string):string {
  const normalized=compact(family).replace(/^思源黑体(?=cn$)/,'sourcehansans').replace(/^思源宋体(?=cn$)/,'sourcehanserif');
  return FAMILY_ALIASES[normalized]||normalized;
}
function aliasKey(f:FontName):string {const n=nodeFont(f);return familyAlias(n.family)+'\0'+compact(n.style);}
function knownPostScript(f:FontName):string|undefined {
  const n=nodeFont(f),family=familyAlias(n.family);
  const match=/^sourcehan(sans|serif)(cn)$/.exec(family);
  const styles=['ExtraLight','Light','Normal','Regular','Medium','SemiBold','Bold','Heavy'];
  const style=styles.find(s=>compact(s)===compact(n.style));
  if(match&&style&&!((match[1]==='serif'&&style==='Normal')||(match[1]==='sans'&&style==='SemiBold'))){
    return `SourceHan${match[1]==='sans'?'Sans':'Serif'}CN-${style}`;
  }
  const pf=/^pingfang(sc|tc|hk)$/.exec(family);
  if(pf){
    const pfStyles=['Ultralight','Thin','Light','Regular','Medium','Semibold'];
    const psStyle=pfStyles.find(s=>compact(s)===compact(n.style));
    if(psStyle)return `PingFang${pf[1].toUpperCase()}-${psStyle}`;
  }
  if(family==='microsoftyahei'){
    const msStyle=({light:'MicrosoftYaHeiLight',regular:'MicrosoftYaHei',bold:'MicrosoftYaHei-Bold'} as Record<string,string>)[compact(n.style)];
    if(msStyle)return msStyle;
  }
}
export function fontCatalog(entries:any[],host:'jsdesign'|'photoshop'):FontFace[] {
  const result=new Map<string,FontFace>();
  for(const entry of entries){
    const f=entry?.fontName||entry;
    const family=f?.family,style=f?.style,ps=f?.postScriptName||entry?.postScriptName;
    if(typeof family!=='string'||!family||typeof style!=='string'||!style)continue;
    if(host==='photoshop'&&(typeof ps!=='string'||!ps))continue;
    const node=nodeFont({family,style}),id=host==='photoshop'?String(ps):JSON.stringify([node.family,node.style]);
    let face=result.get(id);
    if(!face){face={id,node,raws:[],postScriptNames:[]};result.set(id,face);}
    if(!face.raws.some(r=>r.family===family&&r.style===style))face.raws.push({family,style});
    if(typeof ps==='string'&&ps&&!face.postScriptNames.includes(ps))face.postScriptNames.push(ps);
  }
  return [...result.values()];
}
export function planFonts(nodes:BridgeNode[],catalog:FontFace[],choices:Record<string,string>={},preferences:Record<string,string>={}):{mapping:Map<string,FontFace>;issues:Issue[];prompt:FontPrompt} {
  const mapping=new Map<string,FontFace>(),issues:Issue[]=[],requests=new Map<string,FontRequest>(),sources=new Map<string,FontName>();
  const exact=new Map<string,FontFace[]>(),normalized=new Map<string,FontFace[]>(),aliases=new Map<string,FontFace[]>(),ps=new Map<string,FontFace[]>(),known=new Map<string,FontFace[]>();
  const add=(index:Map<string,FontFace[]>,key:string|undefined,f:FontFace)=>{if(!key)return;const list=index.get(key)||[];if(!list.includes(f))list.push(f);index.set(key,list);};
  for(const f of catalog){add(exact,JSON.stringify([f.node.family,f.node.style]),f);add(normalized,fontKey(f.node),f);add(aliases,aliasKey(f.node),f);for(const name of f.postScriptNames)add(ps,name,f);add(known,knownPostScript(f.node),f);}
  const byId=new Map(catalog.map(f=>[f.id,f]));
  walk(nodes,n=>{const checked=new Set<string>();for(const r of n.text?.runs||[]){
    const s=r.style,key=fontIdentity(s);if(checked.has(key))continue;checked.add(key);
    sources.set(key,{family:s.family,style:s.style,...(s.postScriptName?{postScriptName:s.postScriptName}:{})});
    const canonical=nodeFont(s),candidates=(s.postScriptName&&ps.get(s.postScriptName))||(s.postScriptName&&known.get(s.postScriptName))||exact.get(JSON.stringify([canonical.family,canonical.style]))||normalized.get(fontKey(s))||aliases.get(aliasKey(s))||[];
    const explicit=Object.prototype.hasOwnProperty.call(choices,key),chosen=explicit?byId.get(choices[key]):undefined;
    if(explicit&&!chosen)throw new Error('选择的目标字体已失效，请重新检查字体。');
    const remembered=candidates.length!==1&&Object.prototype.hasOwnProperty.call(preferences,key)?byId.get(preferences[key]):undefined;
    const match=chosen||(candidates.length===1?candidates[0]:remembered);
    if(match){mapping.set(key,match);if(explicit||remembered)issues.push(issue(n,'FONT_SUBSTITUTED',`${s.family} / ${s.style} → ${match.node.family} / ${match.node.style}（${remembered&&!explicit?'沿用已保存的':'已确认'}替换，文字保持可编辑；排版可能变化）。`,'warning'));}
    else {
      const reason=candidates.length?'ambiguous':'missing',suggestion=suggestFont(s,catalog);
      requests.set(key,{key,source:sources.get(key)!,reason,candidates:candidates.map(f=>f.id),...(suggestion?{suggested:suggestion.id,hint:'同字族的近似字重，确认后才替换'}:{})});issues.push(issue(n,reason==='ambiguous'?'FONT_AMBIGUOUS':'FONT_MISSING',`字体 ${s.family} / ${s.style} ${reason==='ambiguous'?'存在多个匹配':'未找到'}，请选择目标字体后继续导入。`));
    }
  }});
  for(const key of Object.keys(choices))if(!sources.has(key))throw new Error('字体确认与当前图层不一致，请重新粘贴。');
  const fonts=catalog.map(f=>({id:f.id,...f.node,...(f.postScriptNames[0]?{postScriptName:f.postScriptNames[0]}:{})}));
  const diagnostics=JSON.stringify({
    availableCount:catalog.length,
    requestedCount:sources.size,
    matchedCount:mapping.size,
    unresolved:[...requests.values()].map(request=>({
      reason:request.reason,
      candidateCount:request.candidates.length,
    })),
  },null,2);
  const prompt={requests:[...requests.values()],fonts,diagnostics};
  return {mapping,issues,prompt};
}
function suggestFont(source:FontName,catalog:FontFace[]):FontFace|undefined {
  const weights:Record<string,number>={extralight:250,light:300,normal:350,regular:400,medium:500,semibold:600,bold:700,heavy:900,black:900};
  const weight=weights[compact(nodeFont(source).style)];if(weight===undefined)return;
  const family=familyAlias(nodeFont(source).family),near=catalog.filter(f=>familyAlias(f.node.family)===family&&weights[compact(f.node.style)]!==undefined);
  near.sort((a,b)=>Math.abs(weights[compact(a.node.style)]-weight)-Math.abs(weights[compact(b.node.style)]-weight));
  if(!near.length||(near.length>1&&Math.abs(weights[compact(near[0].node.style)]-weight)===Math.abs(weights[compact(near[1].node.style)]-weight)))return;
  return near[0];
}
export class FontResolutionRequired extends ConversionError {
  constructor(public catalog:FontFace[],public prompt:FontPrompt,issues:Issue[]){super(issues);this.name='FontResolutionRequired';}
}
export function fontKey(font:{family:string;style:string}):string {
  const f=nodeFont(font),key=(s:string)=>s.toLowerCase().replace(/[\s_-]/g,'');
  // Normalize spelling only; substitutions across families or weights need explicit user mapping.
  return key(f.family)+'\0'+key(f.style);
}
export function fontIdentity(font:{family:string;style:string;postScriptName?:string}):string {
  return JSON.stringify([font.family,font.style,font.postScriptName||null]);
}
