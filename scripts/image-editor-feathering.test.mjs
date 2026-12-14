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
 assert.equal(weights[250*512+196],128);assert.equal(weights[250*512+195],0);
 assert.ok(new Set(await rawMask(prepared.workingMask)).size===2,'provider input is still a hard mask');
 const generated=await solid(prepared.work.width,prepared.work.height,'#ff0000');
 const result=await processing.compositeMaskPixels(prepared.original,prepared.mask,generated,prepared.work);
 const pixels=await sharp(result.buffer).ensureAlpha().raw().toBuffer();
 const base=await sharp(prepared.original).ensureAlpha().raw().toBuffer();
 for(let i=0;i<weights.length;i++)if(weights[i]===0)assert.deepEqual(pixels.subarray(i*4,i*4+4),base.subarray(i*4,i*4+4));
 assert.deepEqual([...pixels.subarray((250*512+196)*4,(250*512+196)*4+4)],[255,127,127,255]);
 assert.deepEqual(await rawMask((await processing.prepareObjectMaskImages(source,mask)).mask),weights,'cache reuse never expands twice');
});
test('downsampled object masks pass provider validation with binary padding and a separate feathered blend',async()=>{
 const width=4096,height=3072;
 const source=await solid(width,height,'white'),mask=await rectangle(width,height,100,100,2500),saved=Buffer.from(mask);
 const prepared=await processing.prepareObjectMaskImages(source,mask);
 const policies=load('src/lib/providerImagePolicies.ts',{});
 const provider=load('src/lib/providerImageProcessing.ts',{'server-only':{}});
 const validated=await provider.prepareProviderImageBytes(prepared.workingMask,policies.BINARY_MASK_IMAGE_POLICY);
 assert.strictEqual(validated.bytes,prepared.workingMask,'a valid PNG mask needs no provider-side conversion');
 assert.equal(validated.lossless,true);
 assert.deepEqual([validated.width,validated.height],[2048,1536]);
 const workingSource=await sharp(prepared.workingSource).metadata();
 assert.deepEqual([workingSource.width,workingSource.height],[validated.width,validated.height]);
 assert.equal(prepared.work.crop,undefined);
 const pixels=await rawMask(prepared.workingMask);
 assert.deepEqual([...new Set(pixels)].sort((a,b)=>a-b),[0,255]);
 // The selected rectangle begins at source x=100. Its 28px safety margin
 // begins at x=72, or working x=36; downsampling adds one white pixel at x=35.
 assert.equal(pixels[300*validated.width+34],0);
 assert.equal(pixels[300*validated.width+35],255,'one-pixel padding stays fully editable');
 assert.equal(pixels[300*validated.width+36],255,'the pre-padding white region is retained');
 assert.equal(pixels[300*validated.width+500],255);
 const blend=await rawMask(prepared.mask);
 assert.equal(blend.length,width*height);
 assert.ok(blend.some(value=>value>0&&value<255),'the final full-resolution blend remains feathered');
 assert.deepEqual(mask,saved,'the cached selection is not modified');
 const painted=await processing.prepareBinaryMaskImages(source,mask);
 const validatedPainted=await provider.prepareProviderImageBytes(painted.workingMask,policies.BINARY_MASK_IMAGE_POLICY);
 assert.strictEqual(validatedPainted.bytes,painted.workingMask,'painted-mask preparation remains unchanged');
});
test('small-object margins stay bounded regardless of canvas size and clip at image edges',async()=>{
 for(const size of [128,1024,2048]){
  const prepared=await processing.prepareObjectMaskImages(await solid(size,size,'white'),await rectangle(size,size,0,0,32));
  const weights=await rawMask(prepared.mask),expansion=2;
  assert.equal(weights[0],255);assert.ok(weights[16*size+31+expansion]>0&&weights[16*size+31+expansion]<255);
  assert.equal(weights[16*size+31+expansion+Math.max(2,Math.round(expansion/2))],0);
  assert.equal((await sharp(prepared.mask).metadata()).width,size);
 }
 await assert.rejects(processing.prepareObjectMaskImages(await solid(16,16,'white'),await solid(16,16,'black')),/empty/);
 await assert.rejects(processing.prepareObjectMaskImages(await solid(16,16,'white'),await solid(32,32,'white')),/dimensions/);
});
test('close-up edits retain native detail, persist their placement, and change no pixels outside the full-image mask',async()=>{
 const width=1800,height=2300;
 const base=Buffer.alloc(width*height*4);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=(y*width+x)*4;base[i]=x%251;base[i+1]=y%241;base[i+2]=(x+y)%239;base[i+3]=255;
 }
 const source=await sharp(base,{raw:{width,height,channels:4}}).png().toBuffer();
 const mask=await rectangle(width,height,650,850,660),saved=Buffer.from(mask);
 const prepared=await processing.prepareObjectMaskImages(source,mask);
 assert.deepEqual(mask,saved,'the cached SAM mask stays immutable');
 const crop=prepared.work.crop;
 assert.deepEqual(crop,{left:339,top:539,width:1280,height:1280});
 assert.equal(prepared.work.contentWidth,crop.width,'the close-up is not reduced to the old full-image scale');
 assert.equal((await sharp(prepared.original).metadata()).height,height);
 assert.equal((await sharp(prepared.mask).metadata()).height,height,'analysis and compositing keep full-image coordinates');
 const expectedInput=await sharp(source).extract(crop).removeAlpha().raw().toBuffer();
 assert.deepEqual(await sharp(prepared.workingSource).removeAlpha().raw().toBuffer(),expectedInput);
 const edited=Buffer.alloc(crop.width*crop.height*4);
 for(let y=0;y<crop.height;y++)for(let x=0;x<crop.width;x++){
  const i=(y*crop.width+x)*4;edited[i]=x%256;edited[i+1]=y%256;edited[i+2]=90;edited[i+3]=255;
 }
 const generated=await sharp(edited,{raw:{width:crop.width,height:crop.height,channels:4}}).png().toBuffer();
 const result=await processing.compositeMaskPixels(prepared.original,prepared.mask,generated,JSON.parse(JSON.stringify(prepared.work)));
 const pixels=await sharp(result.buffer).ensureAlpha().raw().toBuffer(),weights=await rawMask(prepared.mask);
 let outsideChanges=0,changed=0;
 for(let i=0;i<weights.length;i++){
  const offset=i*4,differs=!pixels.subarray(offset,offset+4).equals(base.subarray(offset,offset+4));
  if(differs){changed++;if(weights[i]===0)outsideChanges++;}
 }
 assert.ok(changed>100_000);assert.equal(outsideChanges,0);
 const offset=(1000*width+900)*4;
 assert.deepEqual([...pixels.subarray(offset,offset+4)],[(900-crop.left)%256,(1000-crop.top)%256,90,255]);
 assert.equal(weights[1000*width+626],128,'24px expansion has its midpoint at the expected source coordinate');
 assert.equal(weights[1000*width+622],0,'8px feather has bounded support');
 assert.deepEqual([result.width,result.height],[width,height]);
});
test('narrow edge crops remove provider padding and paste into the correct original coordinates',async()=>{
 const source=await solid(180,1200,'white'),mask=await rectangle(180,1200,100,1100,60);
 const prepared=await processing.prepareObjectMaskImages(source,mask),{work}=prepared;
 assert.deepEqual(work.crop,{left:0,top:688,width:180,height:512});
 assert.equal(work.left,166);assert.equal(work.width,512);
 const generated=await sharp(await solid(512,512,'red')).composite([{input:await solid(180,512,'blue'),left:166,top:0}]).png().toBuffer();
 const result=await processing.compositeMaskPixels(prepared.original,prepared.mask,generated,work);
 const pixels=await sharp(result.buffer).ensureAlpha().raw().toBuffer();
 assert.deepEqual([...pixels.subarray((1120*180+120)*4,(1120*180+120)*4+4)],[0,0,255,255]);
 assert.deepEqual([...pixels.subarray((500*180+120)*4,(500*180+120)*4+4)],[255,255,255,255]);
 assert.equal(result.height,1200);
});
test('broad selections and painted masks retain full-scene behavior; corrupt crop metadata is rejected',async()=>{
 const source=await solid(800,600,'white'),mask=await rectangle(800,600,50,50,500);
 const object=await processing.prepareObjectMaskImages(source,mask);
 assert.equal(object.work.crop,undefined);
 const painted=await processing.prepareBinaryMaskImages(source,mask);
 assert.equal(painted.work.crop,undefined);
 const generated=await solid(800,600,'red');
 for(const crop of [{left:-1,top:0,width:100,height:100},{left:750,top:0,width:100,height:100},{left:0,top:.5,width:100,height:100}]){
  await assert.rejects(processing.compositeMaskPixels(source,mask,generated,{...painted.work,crop}),/region/);
 }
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

test('encoded EXIF-oriented sources composite identically to existing normalized PNG snapshots', async () => {
 const width=6,height=4;
 const colors=Buffer.alloc(width*height*3);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=(y*width+x)*3;colors[i]=x*35;colors[i+1]=y*60;colors[i+2]=90;
 }
 const encoded=await sharp(colors,{raw:{width,height,channels:3}}).jpeg({quality:95})
  .withMetadata({orientation:6}).withIccProfile('p3').toBuffer();
 const normalized=await sharp(encoded).rotate().toColourspace('srgb').ensureAlpha().png().toBuffer();
 const size=await sharp(normalized).metadata();
 assert.deepEqual([size.width,size.height],[height,width]);
 const mask=await rectangle(size.width,size.height,1,1,2);
 const generated=await solid(size.width,size.height,'red');
 const work={width:size.width,height:size.height,left:0,top:0,contentWidth:size.width,contentHeight:size.height};
 const current=await processing.compositeMaskPixels(encoded,mask,generated,work);
 const legacy=await processing.compositeMaskPixels(normalized,mask,generated,work);
 assert.deepEqual([current.width,current.height],[size.width,size.height]);
 assert.deepEqual(await sharp(current.buffer).raw().toBuffer(),await sharp(legacy.buffer).raw().toBuffer());
});
