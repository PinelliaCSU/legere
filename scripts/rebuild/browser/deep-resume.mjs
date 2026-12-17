// Port of the rebuild kit's gate. See docs/rebuild/browser.md.
// The gate holds page 2 and the outline until verification ends. No npm dependencies.
function check(ok, message) {
  if (!ok) throw new Error(message)
}
export function blockedDocument(makeCanvas, pageCount = 1200, pageSize) {
  const requests=[], rendered=[], texts=[]
  let release
  const held=new Promise(resolve=>{ release=resolve })
  let disposed=false
  const open=()=>check(!disposed,'Access to closed document')
  const doc={
    docId:7,pageCount,
    async getPage(n) {
      open()
      check(Number.isInteger(n) && n>0 && n<=pageCount,'Bad page number')
      requests.push(n)
      if(n===2) await held
      open()
      const { widthPt, heightPt } = pageSize?.(n) ?? {
        widthPt: n === 900 ? 842 : n === 901 ? 1440 : 595,
        heightPt: n === 900 ? 595 : n === 901 ? 720 : 842,
      }
      const token=n===900?'DEEPANCHOR':'PAGE'+n
      return {pageNo:n,geometry:{widthPt,heightPt,rotation:0},
        async getTextContent(){
          open()
          texts.push(n)
          return {text:token,itemStarts:[0],items:[{str:token,x:30,y:heightPt-60,width:120,height:18,fontSize:18}]}
        },
        render(req){
          open()
          const zoom=req.scale*(req.pixelRatio??1)
          const w=req.clipBox?.w??Math.ceil(widthPt*zoom)
          const h=req.clipBox?.h??Math.ceil(heightPt*zoom)
          const canvas=makeCanvas(w,h,n)
          rendered.push(n)
          let stopped=false
          return {cancel(){stopped=true},promise:Promise.resolve().then(()=>{
            if(stopped||disposed) throw Object.assign(new Error('Canceled'),{code:'E_CANCELED'})
            return canvas
          })}
        }}
    },
    async getOutline(){await held;return []},
    async getMetadata(){return {title:null,author:null,subject:null,keywords:null,producer:null,creator:null,creationDate:null}},
    async dispose(){disposed=true;release()}
  }
  return {doc,requests,rendered,texts,release}
}

export async function verifyDeepResume(driver, mode='continuous', timeoutMs=5000) {
  check(['continuous','single'].includes(mode),'Unsupported mode')
  const fixture=blockedDocument((w,h,n)=>driver.makeCanvas(w,h,n))
  const writes=[]
  const abort=new AbortController()
  let timer
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('Target cannot depend on page 2 or outline. Requested pages: '+fixture.requests.slice(0,10).join(','))),timeoutMs)
  })
  const underDeadline = op => Promise.race([Promise.resolve().then(op),deadline])
  try {
    await underDeadline(()=>driver.mount({
      doc:fixture.doc, progress:{documentId:7,pageNo:900,scrollRatio:0,zoom:1.5,mode,updatedAt:'2026-01-01T00:00:00Z'},
      viewport:{width:1000,height:640,dpr:1}, signal:abort.signal,
      onProgress:p=>writes.push(p.pageNo)
    }))
    await underDeadline(()=>driver.waitForVisibleCanvas(900))
    const firstPages=[...new Set(fixture.requests)]
    check(fixture.requests[0]===900,'First app getPage must be 900')
    check(firstPages.length<=5,'Too many page requests before first visible target')
    check(fixture.rendered.includes(900),'Target canvas was not rendered')
    check(!writes.some(n=>n!==900),'Wrong progress before target')
    const text=await underDeadline(()=>driver.selectAndCopy(900))
    check(fixture.texts.includes(900) && text.includes('DEEPANCHOR'),'Text layer or selection failed')
    await underDeadline(()=>driver.nextPage())
    await underDeadline(()=>driver.waitForVisibleCanvas(901))
    check(fixture.rendered.includes(901),'Page 901 was not drawn')
    check(!writes.includes(1),'Spurious progress write for page 1')
    return {mode,firstPages,selected:true,nextCanvas:901}
  } finally {
    clearTimeout(timer)
    abort.abort()
    fixture.release()
    try {await driver.unmount()} finally {await fixture.doc.dispose()}
  }
}
