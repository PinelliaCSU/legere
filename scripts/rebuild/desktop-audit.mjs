// Only invoked for the generated 1,200-page mixed fixture. Inspect the
// packaged WebView2 compositor separately from the timed ABBA observations.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

// The raw and Flate streams decode to the same striped 5,000 x 7,000 image.
// Check the pixels after composition rather than trusting canvas dimensions.
export async function inspectScan({ send,evaluate }) {
  const { data } = await send('Page.captureScreenshot',{format:'png',fromSurface:true})
  const pixels = await evaluate(`(async()=>{
    const image = new Image()
    image.src = 'data:image/png;base64,${data}'
    await image.decode()
    const crop = document.createElement('canvas')
    crop.width = crop.height = 512
    const ctx = crop.getContext('2d')
    ctx.drawImage(image,256-Math.floor(image.width/2),256-Math.floor(image.height/2))
    const rgba = ctx.getImageData(0,0,512,512).data
    let dark=0,light=0
    for(let i=0;i<rgba.length;i+=4) {
      if(rgba[i]<90) dark++
      if(rgba[i]>200) light++
    }
    return {dark,light,crop:crop.toDataURL().split(',')[1]}
  })()`)
  assert(pixels.dark>30000 && pixels.light>30000,'Scan stripes are missing')
  return { dark:pixels.dark, light:pixels.light,
    pngSha256:createHash('sha256').update(Buffer.from(pixels.crop,'base64')).digest('hex') }
}

// Compare the compositor to the unscaled production bitmaps around their
// common corner, in page-relative physical pixels. This includes both seams.
async function captureSeams({ send,evaluate }) {
  const { data } = await send('Page.captureScreenshot',{format:'png',fromSurface:true})
  const {source,screen,...stats} = await evaluate(`(async()=>{
    const img=new Image()
    img.src='data:image/png;base64,${data}'
    await img.decode()
    const sx=img.width/innerWidth,sy=img.height/innerHeight
    const tiles=[...document.querySelectorAll('[data-page="1"] canvas')].filter(c=>c.width && c.height)
    const boxes=tiles.map(c=>c.getBoundingClientRect())
    const x=Math.round(sx*Math.min(...boxes.map(b=>b.left)))
    const y=Math.round(sy*Math.min(...boxes.map(b=>b.top)))
    const origin=864, size=320
    const make=()=>{
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=size
      return canvas.getContext('2d')
    }
    const src=make(),display=make()
    let sources=0
    for (const [i,c] of tiles.entries()) {
      const dx=Math.round((boxes[i].left*sx-x)/1024)
      const dy=Math.round((boxes[i].top*sy-y)/1024)
      if (dx<0 || dx>1 || dy<0 || dy>1) continue
      src.drawImage(c,dx*1024-origin,dy*1024-origin)
      sources++
    }
    display.drawImage(img,-(x+origin),-(y+origin))
    const a=src.getImageData(0,0,size,size).data
    const b=display.getImageData(0,0,size,size).data
    const dock=document.querySelector('.lg-reader-dock')?.getBoundingClientRect()
    const dockTop=dock?Math.round(sy*dock.top):img.height
    let differences=0,uncovered=0,edgeDifferences=0,firstMismatchY=null,lastMismatchY=null
    for (let i=0;i<size*size;++i) {
      if (!a[i*4+3]) uncovered++
      if ([0,1,2,3].some(k=>a[i*4+k]!==b[i*4+k])) {
        differences++
        lastMismatchY=y+origin+Math.floor(i/size)
        firstMismatchY??=lastMismatchY
        if (Math.abs(i%size-159.5)<2 || Math.abs(Math.floor(i/size)-159.5)<2) edgeDifferences++
      }
    }
    return { x,y,sx,sy,sources,uncovered,pixels:size*size,differences,edgeDifferences,
      firstMismatchY,lastMismatchY,dockTop,cropTop:y+origin,cropBottom:y+origin+size,
      source:src.canvas.toDataURL().split(',')[1],screen:display.canvas.toDataURL().split(',')[1] }
  })()`)
  const sha = data=>createHash('sha256').update(Buffer.from(data,'base64')).digest('hex')
  return { ...stats,sourceSha256:sha(source),screenSha256:sha(screen) }
}

export async function inspectSeams(context) {
  // The fixed bottom toolbar and its shadow can overlap the bottom of the
  // sample. Keep that capture, scroll without changing scale, then check the
  // same 320 x 320 source area in full, away from the controls.
  const initial=await captureSeams(context)
  await context.evaluate(`(async()=>{
    document.querySelector('.lg-reader').scrollTop=200
    for (let n=0;n<5;n++) await new Promise(requestAnimationFrame)
  })()`)
  const visible=await captureSeams(context)
  assert.equal(initial.sourceSha256,visible.sourceSha256)
  assert(visible.cropTop>=0 && visible.cropBottom+100 < visible.dockTop)
  return { ...visible,initial }
}

export async function inspectReader({ send, evaluate, wait, nativeTree }) {
  await mkdir('.tmp/rebuild',{recursive:true})
  const folder = await mkdtemp('.tmp/rebuild/inspect-')
  console.log('Synthetic screenshots', folder)
  const snap = async name => {
    const { data } = await send('Page.captureScreenshot',{format:'png',fromSurface:true})
    assert(data?.length > 1000)
    await writeFile(join(folder,name+'.png'), Buffer.from(data,'base64'))
    return data
  }
  const key = async (key, code, virtual, modifiers=0) => {
    const params = { key,code,modifiers,windowsVirtualKeyCode:virtual }
    await send('Input.dispatchKeyEvent',{type:'rawKeyDown',...params})
    await send('Input.dispatchKeyEvent',{type:'keyUp',...params})
  }
  const tree = async () => (await send('Accessibility.getFullAXTree',{})).nodes.filter(n=>!n.ignored)
  const named = (nodes,role,name) => nodes.filter(n=>n.role?.value===role && n.name?.value===name)
  const details = {}
  await send('Accessibility.enable',{})
  const nodes = await tree()
  if (nativeTree) details.uia = await nativeTree()
  details.ax = {
    page:named(nodes,'group','第 900 页').length,
    title:named(nodes,'StaticText','DEEPANCHOR').length,
    previous:named(nodes,'button','上一页').length,
    next:named(nodes,'button','下一页').length,
    canvas:nodes.filter(n=>n.role?.value==='Canvas').length,
  }
  const data = await snap('page900')
  // Check the red title on the actual screenshot, independently from the
  // canvas allocation. A blank bitmap or wrong rotation fails this check.
  details.ink = await evaluate(`(async()=>{
    const img = new Image()
    img.src = 'data:image/png;base64,${data}'
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img,0,0)
    const sx = img.width/innerWidth, sy = img.height/innerHeight
    const span = [...document.querySelectorAll('[data-page="900"] .lg-text-layer span')].find(s=>s.textContent==='DEEPANCHOR')
    if (!span) throw Error('Missing text span')
    const rect = span.getBoundingClientRect()
    const x = Math.max(0,Math.floor((rect.left-40)*sx))
    const y = Math.max(0,Math.floor((rect.top-40)*sy))
    const w = Math.min(img.width-x,Math.ceil((rect.width+80)*sx))
    const h = Math.min(img.height-y,Math.ceil((rect.height+80)*sy))
    const pixels = ctx.getImageData(x,y,w,h).data
    let ink=0, outside=0, left=Infinity,right=0,top=Infinity,bottom=0
    for(let p=0;p<w*h;p++) {
      if(pixels[p*4] < 140 || pixels[p*4+1] > 100 || pixels[p*4+2] > 95) continue
      const cx=(x+p%w+.5)/sx, cy=(y+Math.floor(p/w)+.5)/sy
      ink++
      if(cx<rect.left-1||cx>rect.right+1||cy<rect.top-1||cy>rect.bottom+1) outside++
      left=Math.min(left,cx);right=Math.max(right,cx);top=Math.min(top,cy);bottom=Math.max(bottom,cy)
    }
    return { width:img.width,height:img.height,ink,outside,
      textBox:[rect.left,rect.top,rect.right,rect.bottom],inkBox:[left,top,right,bottom] }
  })()`)
  await key('f','KeyF',70,2)
  await wait('focused find input',()=>evaluate('document.activeElement?.matches(".lg-docsearch input")'))
  await send('Input.insertText',{text:'DEEPANCHOR'})
  await key('Enter','Enter',13)
  await wait('focused title highlight',()=>evaluate('!!document.querySelector(\'[data-page="900"] [data-active-hit]\')'))
  details.highlight = await evaluate(`(()=>{
    const t=[...document.querySelectorAll('[data-page="900"] .lg-text-layer span')].find(s=>s.textContent==='DEEPANCHOR').getBoundingClientRect()
    const h=document.querySelector('[data-page="900"] [data-active-hit]').getBoundingClientRect()
    const view=document.querySelector('.lg-reader').getBoundingClientRect()
    const panel=document.querySelector('.lg-docsearch').getBoundingClientRect()
    return { edgeError:Math.max(...['left','right','top','bottom'].map(k=>Math.abs(t[k]-h[k]))),
      visible:h.top>=view.top && h.bottom<=view.bottom && h.left>=view.left &&
        h.right<=view.right && view.right<=panel.left+1 }
  })()`)
  const marked = await snap('find')
  // A highlight can match the text geometry yet paint an opaque rectangle
  // over the actual letters. Check contrast on the composed screen too.
  details.highlight.pixels = await evaluate(`(async()=>{
    const img=new Image()
    img.src='data:image/png;base64,${marked}'
    await img.decode()
    const rect=document.querySelector('[data-page="900"] [data-active-hit]').getBoundingClientRect()
    const sx=img.width/innerWidth,sy=img.height/innerHeight
    const w=Math.floor(rect.width*sx)-6,h=Math.floor(rect.height*sy)-6
    const canvas=document.createElement('canvas')
    canvas.width=w
    canvas.height=h
    const context=canvas.getContext('2d')
    context.drawImage(img,-Math.round(rect.left*sx)-3,-Math.round(rect.top*sy)-3)
    const pixels=context.getImageData(0,0,w,h).data
    const counts=new Uint32Array(256)
    for(let i=0;i<pixels.length;i+=4){
      counts[Math.round(.2126*pixels[i]+.7152*pixels[i+1]+.0722*pixels[i+2])]++
    }
    const q=rank=>{let n=0;for(let i=0;i<counts.length;i++){n+=counts[i];if(n>=w*h*rank)return i}}
    return {samples:w*h,luma10:q(.1),luma90:q(.9)}
  })()`)
  await key('Escape','Escape',27)
  await wait('return to reading',()=>evaluate('!document.querySelector(".lg-docsearch") && document.activeElement===document.querySelector(".lg-reader")'))
  await key('ArrowRight','ArrowRight',39)
  await wait('next page via keyboard',()=>evaluate(`document.querySelector(".lg-page-capsule b")?.textContent==='901' &&
    window.__paper(901,[1440,720,1.5])?.gap <= 1`))
  await snap('page901')
  details.keyboardNext = named(await tree(),'group','第 901 页').length
  await key('ArrowLeft','ArrowLeft',37)
  await wait('previous page via keyboard',()=>evaluate(`document.querySelector(".lg-page-capsule b")?.textContent==='900' &&
    window.__paper(900,[842,595,1.5])?.gap <= 1`))
  details.keyboardPrevious = true
  await send('Accessibility.disable',{})
  console.log('Reader audit', JSON.stringify(details))
  assert.deepEqual(details.ax,{page:1,title:1,previous:1,next:1,canvas:0})
  assert.equal(details.keyboardNext,1)
  if (nativeTree) {
    const u = details.uia
    assert.equal(u.page,1)
    assert.equal(u.title,1)
    assert.equal(u.previous,1)
    assert.equal(u.next,1)
    assert(u.previousFocusable && u.nextFocusable)
    assert(u.previousRole==='ControlType.Button' && u.nextRole==='ControlType.Button')
  }
  assert(details.ink.ink>1000 && details.ink.outside===0,'Screenshot glyphs outside selectable text')
  assert(details.highlight.visible && details.highlight.edgeError<=1,'Highlight does not match title')
  assert(details.highlight.pixels.luma90-details.highlight.pixels.luma10>80,'Highlight obscures glyphs')
  return details
}

// Verify all sixteen steps in the independently generated image on page
// 900 of the 526 MiB volume. Read real composited pixels, outside both the
// glyphs and transitions, so an allocated yet blank image cannot pass.
export async function inspectPlate({send,evaluate}) {
  const { data } = await send('Page.captureScreenshot',{format:'png',fromSurface:true})
  const sample = await evaluate(`(async()=>{
    const image = new Image()
    image.src = 'data:image/png;base64,${data}'
    await image.decode()
    const page = document.querySelector('[data-page="900"]')
    const text = page.querySelector('.lg-text-layer').textContent
    const r = page.getBoundingClientRect()
    const b = parseFloat(getComputedStyle(page).borderLeftWidth)
    const sx = image.width/innerWidth, sy = image.height/innerHeight
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image,0,0)
    const levels = []
    const y = Math.round((r.top+b+(r.height-2*b)*(595-75-256+28)/595)*sy)
    for (let i=0;i<16;++i) {
      const x = Math.round((r.left+b+(r.width-2*b)*(42+(i+.5)*28)/842)*sx)
      const bytes = ctx.getImageData(x-8,y-8,16,16).data
      let min=255,max=0
      for (let j=0;j<bytes.length;j+=4) {
        if (bytes[j+3]!==255) throw Error('Image region outside the screen')
        min=Math.min(min,bytes[j],bytes[j+1],bytes[j+2])
        max=Math.max(max,bytes[j],bytes[j+1],bytes[j+2])
      }
      levels.push([min,max])
    }
    return { page:text.includes('P0900') && text.includes('DEEPANCHOR'),levels,pixels:16*16*16 }
  })()`)
  assert(sample.page)
  assert.deepEqual(sample.levels,Array.from({length:16},(_,i)=>[i*17,i*17]))
  return sample
}
