import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
const require = createRequire(import.meta.url), sharp = require('sharp');
function load(file, deps) {
 const m={exports:{}};
 const {outputText}=ts.transpileModule(readFileSync(new URL('../'+file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
 new Function('require','module','exports',outputText)(name=>name in deps?deps[name]:require(name),m,m.exports);return m.exports;
}
const helper=load('src/lib/maskGeneration.ts',{'@/lib/utils/mediaUtils':load('src/lib/utils/mediaUtils.ts',{})});
const processing=load('src/lib/maskGenerationServer.ts',{'./maskGeneration':helper,'./gcs':{}});
const solid=(w,h,color)=>sharp({create:{width:w,height:h,channels:4,background:color}}).png().toBuffer();
async function rectangle(w,h,left,top,size) {
 const raw=Buffer.alloc(w*h);for(let y=top;y<Math.min(h,top+size);y++)raw.fill(255,y*w+left,y*w+Math.min(w,left+size));
 return sharp(raw,{raw:{width:w,height:h,channels:1}}).png().toBuffer();
}
const rawMask=buffer=>sharp(buffer).greyscale().raw().toBuffer();
test('object masks expand slightly, blend only a narrow border, and leave cached selections untouched',async()=>{
 const source=await solid(512,512,'#ffffff'),mask=await rectangle(512,512,200,200,100),before=Buffer.from(mask);
 const prepared=await processing.prepareObjectMaskImages(source,mask),weights=await rawMask(prepared.mask);
 assert.deepEqual(mask,before);
 assert.equal(weights[250*512+200],255);assert.equal(weights[250*512+199],255);
 assert.equal(weights[250*512+198],128);assert.equal(weights[250*512+197],0);
 assert.ok(new Set(await rawMask(prepared.workingMask)).size===2,'provider input is still a hard mask');
 const generated=await solid(prepared.work.width,prepared.work.height,'#ff0000');
 const result=await processing.compositeMaskPixels(prepared.original,prepared.mask,generated,prepared.work);
 const pixels=await sharp(result.buffer).ensureAlpha().raw().toBuffer();
 const base=await sharp(prepared.original).ensureAlpha().raw().toBuffer();
 for(let i=0;i<weights.length;i++)if(weights[i]===0)assert.deepEqual(pixels.subarray(i*4,i*4+4),base.subarray(i*4,i*4+4));
 assert.deepEqual([...pixels.subarray((250*512+198)*4,(250*512+198)*4+4)],[255,127,127,255]);
 assert.deepEqual(await rawMask((await processing.prepareObjectMaskImages(source,mask)).mask),weights,'cache reuse never expands twice');
});
test('feathering scales with resolution, clips at image edges and preserves zero-sized gaps beyond its support',async()=>{
 for(const size of [128,1024,2048]){
  const prepared=await processing.prepareObjectMaskImages(await solid(size,size,'white'),await rectangle(size,size,0,0,32));
  const weights=await rawMask(prepared.mask),expansion=Math.max(2,Math.min(8,Math.round(size/256)));
  assert.equal(weights[0],255);assert.ok(weights[16*size+31+expansion]>0&&weights[16*size+31+expansion]<255);
  assert.equal(weights[16*size+31+expansion+Math.max(2,Math.round(expansion/2))],0);
  assert.equal((await sharp(prepared.mask).metadata()).width,size);
 }
 await assert.rejects(processing.prepareObjectMaskImages(await solid(16,16,'white'),await solid(16,16,'black')),/empty/);
 await assert.rejects(processing.prepareObjectMaskImages(await solid(16,16,'white'),await solid(32,32,'white')),/dimensions/);
});
test('fractional blending handles transparent RGBA without dark halos, while 0 and 255 stay byte exact',async()=>{
 const source=await solid(3,1,{r:0,g:0,b:255,alpha:.5});
 const mask=await sharp(Buffer.from([0,128,255]),{raw:{width:3,height:1,channels:1}}).png().toBuffer();
 const work={width:3,height:1,left:0,top:0,contentWidth:3,contentHeight:1};
 const generated=await solid(3,1,{r:255,g:0,b:0,alpha:.25});
 const result=await processing.compositeMaskPixels(source,mask,generated,work);
 const pixels=await sharp(result.buffer).ensureAlpha().raw().toBuffer();
 assert.deepEqual([...pixels.subarray(0,4)],[0,0,255,128]);
 assert.deepEqual([...pixels.subarray(8,12)],[255,0,0,64]);
 assert.ok(pixels[4]>=85&&pixels[4]<=86);assert.equal(pixels[5],0);assert.ok(pixels[6]>=169&&pixels[6]<=170);assert.equal(pixels[7],96);
});
