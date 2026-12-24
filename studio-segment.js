'use strict'
// A local, seeded segmentation model. Fit the surface colour and its spread
// to the actual frame, then keep connected components, not every similar RGB
// in the picture. Shared by the preview and the isolated full-size renderer.
;(() => {
  const clamp = (x, max) => Math.max(0, Math.min(max,x))
  const luminance = (r,g,b) => (54*r + 183*g + 19*b) / 256
  const positions = {
    bottom:[[.5,.84],[.23,.81],[.77,.81],[.36,.91],[.64,.91]],
    top:[[.5,.16],[.23,.19],[.77,.19],[.36,.09],[.64,.09]],
    left:[[.16,.5],[.18,.27],[.18,.73]],
    right:[[.84,.5],[.82,.27],[.82,.73]],
    center:[[.5,.5],[.46,.5],[.54,.5]],
    background:[[.03,.03],[.97,.03],[.03,.97],[.97,.97]],
  }

  function paint({data,width,height}, {color,tolerance,anchor,points}) {
    const automatic = !points.length
    if (automatic && anchor === 'manual') return 0
    // Bound the working set on large originals. Every output pixel is
    // coloured at its own luminance; the original is never downscaled.
    const ratio = Math.min(1,1280/Math.max(width,height))
    const w = Math.max(1,Math.round(width*ratio)), h = Math.max(1,Math.round(height*ratio))
    const n = w*h
    const light = new Uint8Array(n), red = new Int16Array(n), blue = new Int16Array(n)
    const mask = new Uint8Array(n), seen = new Uint8Array(n), queue = new Int32Array(n)
    for (let y=0,i=0;y<h;y++) {
      const row = Math.floor((y+.5)*height/h)*width
      for (let x=0;x<w;x++,i++) {
        const p = 4*(row+Math.floor((x+.5)*width/w))
        const r=data[p],g=data[p+1],b=data[p+2]
        light[i]=luminance(r,g,b)
        red[i]=r-g
        blue[i]=b-g
        if (!data[p+3]) seen[i]=255
      }
    }
    function sample(x,y) {
      const col=clamp(Math.floor(x*w),w-1), row=clamp(Math.floor(y*h),h-1)
      const seed=row*w+col
      if (seen[seed]===255) return null
      const radius=Math.min(8,Math.floor(Math.min(w,h)/100))
      let a=0,b=0,c=0,s=0,total=0
      for (let j=Math.max(0,row-radius);j<=Math.min(h-1,row+radius);j++) {
        for (let k=Math.max(0,col-radius);k<=Math.min(w-1,col+radius);k++) {
          const i=j*w+k
          if (seen[i]===255 || Math.abs(light[i]-light[seed])>30 ||
              Math.abs(red[i]-red[seed])+Math.abs(blue[i]-blue[seed])>35) continue
          a+=light[i]; b+=red[i]; c+=blue[i]; s+=light[i]**2; total++
        }
      }
      const l=a/total
      return {seed,l,u:b/total,v:c/total,sigma:Math.sqrt(Math.max(0,s/total-l*l))}
    }
    function distance(a,b) { return Math.abs(a.l-b.l)+2*(Math.abs(a.u-b.u)+Math.abs(a.v-b.v)) }
    const foreground = automatic ? (positions[anchor]||[]).map(([x,y])=>sample(x,y)).filter(Boolean) :
      points.filter(p=>!p.exclude).map(p=>sample(p.x,p.y)).filter(Boolean)
    const everything=automatic && anchor==='all'
    if (!foreground.length && !everything) return 0
    if (automatic && foreground.length) {
      // Prefer a representative patch, not a handle, reflection or object
      // occluding one of the proposed surface locations.
      const cost = p => foreground.reduce((s,q)=>s+Math.min(120,distance(p,q)),0)+p.sigma*2
      const best = foreground.reduce((a,b)=>cost(b)<cost(a)?b:a)
      foreground.splice(0,foreground.length,...(anchor==='background' ?
        foreground.filter(p=>distance(p,best)<70) : [best]))
    }
    let stamp=0
    function region({seed,l,u,v,sigma}, value) {
      const lRange=15+tolerance*1.35+Math.min(12,sigma)*2
      const cRange=9+tolerance*.65
      const lWeight=1/(lRange*lRange), cWeight=1/(cRange*cRange)
      stamp++
      let start=0,end=0
      function add(i) {
        if (seen[i]===stamp || seen[i]===255) return
        seen[i]=stamp
        const score=(light[i]-l)**2*lWeight+((red[i]-u)**2+(blue[i]-v)**2)*cWeight
        if (score>1 && i!==seed) return
        mask[i]=value
        queue[end++]=i
      }
      add(seed)
      while (start<end) {
        const i=queue[start++], x=i%w
        if (x) add(i-1)
        if (x<w-1) add(i+1)
        if (i>=w) add(i-w)
        if (i<n-w) add(i+w)
      }
    }
    if (everything) mask.fill(1)
    else {
      for (const seed of foreground) region(seed,1)
      for (const p of points) if (p.exclude) {
        const seed=sample(p.x,p.y)
        if (seed) region(seed,0)
      }
    }
    let count=0,total=0
    for (let i=0;i<n;i++) if (mask[i] && seen[i]!==255) {count++;total+=light[i]}
    if (!count || (automatic && !everything && (count<n*.015 || count>n*.97))) return 0

    const tone=total/count, rgb=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16))
    const table=new Uint8ClampedArray(256*3)
    // Shade the requested pigment with the local texture. Keep specular
    // reflections bright, even when the target is significantly darker.
    for (let l=0;l<=255;l++) {
      const delta=l-tone
      const shine=Math.max(0,delta/Math.max(1,255-tone))**3
      for (let c=0;c<3;c++) {
        const shaded=delta<0 ? rgb[c]*l/Math.max(1,tone) : rgb[c]+delta*.85
        table[l*3+c]=shaded+(255-shaded)*shine
      }
    }
    let changed=0
    for(let y=0,p=0;y<height;y++) {
      const row=Math.floor((y+.5)*h/height)*w
      for(let x=0;x<width;x++,p+=4) {
        const i=row+Math.floor((x+.5)*w/width)
        if (!mask[i] || !data[p+3]) continue
        const r=data[p],g=data[p+1],b=data[p+2]
        const l=Math.round(luminance(r,g,b))
        if (!everything && ratio<1 && (Math.abs(l-light[i])>50 ||
            Math.abs(r-g-red[i])+Math.abs(b-g-blue[i])>55)) continue
        const t=l*3
        data[p]=table[t]; data[p+1]=table[t+1]; data[p+2]=table[t+2]
        changed++
      }
    }
    return changed
  }
  if (typeof module !== 'undefined') module.exports=paint
  else window.demPaintPixels=paint
})()
