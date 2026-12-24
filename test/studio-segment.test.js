'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const paint = require('../studio-segment')

function raster(width, height, rgb) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const pixel = rgb(x,y)
    data.set([...pixel, ...(pixel.length === 3 ? [255] : [])],(y*width+x)*4)
  }
  return {width,height,data}
}
const opts = {color:'#32934a', anchor:'bottom', points:[], tolerance:45}
const at = (im,x,y)=>Array.from(im.data.slice((y*im.width+x)*4,(y*im.width+x+1)*4))
const point = (x,y,exclude=false)=>({x,y,exclude})
test('a surface is isolated from hardware, including a disconnected patch of the very same colour',()=>{
  const im=raster(100,120,(x,y)=>y>=60||y<10?[201+x/3,193+x/3,183+x/3]:[86,90,145])
  const before=im.data.slice()
  const changed=paint(im,opts)
  assert.equal(changed,6000)
  assert.deepEqual(im.data.slice(0,60*400),before.slice(0,60*400))
  const dark=at(im,10,100),light=at(im,85,100)
  assert.ok(dark[1]>dark[0]*2 && dark[1]>dark[2])
  assert.ok(light[1]>dark[1])
})
test('manual selection, adding and excluding a region, never changes alpha',()=>{
  const make=()=>raster(100,80,(x,y)=>x===50?[0,0,0,0]:[210,201,193,x<50?158:255])
  const im=make()
  assert.equal(paint(im,{...opts,anchor:'manual'}),0)
  const points=[point(.3,.5),point(.8,.5)]
  assert.equal(paint(make(),{...opts,points}),99*80)
  assert.equal(paint(im,{...opts,points:[...points,point(.8,.5,true)]}),50*80)
  assert.equal(at(im,1,1)[3],158)
  assert.deepEqual(at(im,50,5),[0,0,0,0])
  assert.deepEqual(at(im,99,79),[210,201,193,255])
})
test('manual points override the inferred side, even on the last pixel',()=>{
  const im=raster(40,40,(_,y)=> y>20?[15,25,100]:[240,240,240])
  paint(im,{...opts,anchor:'top',points:[point(1,1)]})
  assert.deepEqual(at(im,5,4),[240,240,240,255])
  assert.ok(at(im,39,39)[1]>at(im,39,39)[2])
})
test('unknown or uncertain automatic regions request user input, full image is explicit',()=>{
  const im=raster(30,40,()=>[180,180,180])
  assert.equal(paint(im,opts),0)
  assert.equal(paint(im,{...opts,anchor:'all'}),1200)
})
test('tolerance allows including adjacent shades and respects a narrow contrasting edge',()=>{
  const make=()=>raster(120,50,(x)=>x>90?[1,8,90]:x>60?[148,142,138]:[205,200,195])
  const fill=tolerance=>paint(make(),{...opts,tolerance,points:[point(.2,.3)]})
  assert.ok(fill(5)<fill(85))
  assert.ok(fill(85)<=91*50)
})
test('multimegapixel images retain the exact resolution and untouched pixels',()=>{
  const im=raster(1500,1000,(_,y)=>y<330?[1,2,3]:[220,210,198])
  paint(im,opts)
  assert.deepEqual(at(im,800,328),[1,2,3,255])
  assert.ok(at(im,800,333)[1]>at(im,800,333)[0])
  assert.equal(im.data.length,6000000)
})
