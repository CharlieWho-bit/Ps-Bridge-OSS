import test from 'node:test';
import assert from 'node:assert/strict';
import { planPhotoshopRasterization } from '../src/photoshop/raster-plan';
import { ConversionError } from '../src/shared/protocol';

const solidFill={enabled:true,mode:{_value:'normal'},opacity:100,color:{red:86,green:122,blue:54}};
const bevelEmboss={enabled:true,bevelStyle:{_value:'outerBevel'},highlightMode:{_value:'screen'},shadowMode:{_value:'multiply'}};

function plan(extraEffects:Record<string,unknown>,withBackdrop=true){
  const layer={id:1,name:'颜色叠加像素层',kind:'pixel',visible:true,opacity:100};
  const backdrop={id:2,name:'未选中的底图',kind:'pixel',visible:true,opacity:100};
  const descriptors=new Map<number,unknown>([
    [1,{layerKind:1,mode:{_value:'normal'},layerEffects:{solidFill,...extraEffects}}],
    [2,{layerKind:1,mode:{_value:'normal'}}],
  ]);
  return planPhotoshopRasterization(withBackdrop?[layer,backdrop]:[layer],[1],{},descriptors,async()=>false,()=>{});
}

test('rasterizing a layer with unverified compound effects cannot drop a visible backdrop',async()=>{
  for(const effects of [{bevelEmboss},{unrecognizedEffect:{enabled:true,mode:{_value:'normal'}}}]){
    await assert.rejects(plan(effects),error=>error instanceof ConversionError&&
      error.issues.some(issue=>issue.code==='RASTER_SCOPE_UNSAFE'&&issue.nodeId==='1'));
  }
  assert.equal((await plan({bevelEmboss},false)).units.size,1);
});

test('rasterizing color overlay permits disabled compound effects and independently compositable presets',async()=>{
  const result=await plan({
    bevelEmboss:{...bevelEmboss,enabled:false,present:true},
    dropShadow:{enabled:true,mode:{_value:'multiply'},color:{red:0,green:0,blue:0}},
    outerGlow:{enabled:true,mode:{_value:'screen'},color:{red:255,green:255,blue:255}},
  });
  assert.equal(result.units.size,1);
  assert.deepEqual(result.confirmation,[]);
});
