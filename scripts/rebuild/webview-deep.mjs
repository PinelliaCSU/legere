// Exercise the 40.6-million CSS pixel document with the production input,
// keyboard handler, sparse geometry, tile renderer and selectable text.
import assert from 'node:assert/strict'

export async function deepBook({evaluate,send,wait}) {
  async function page(n) {
    const mark='P'+String(n).padStart(4,'0')
    const measure=async()=>evaluate(`(() => {
      if (document.querySelector('.lg-page-capsule b')?.textContent!=='${n}') return
      const b=window.__paper(${n},[595,842,4])
      if (!b?.visible || b.stale || b.gap>1) return
      const slot=document.querySelector('[data-page="${n}"]')
      const text=slot?.querySelector('.lg-text-layer')
      if (!text?.textContent.includes('${mark}')) return
      const rect=slot.getBoundingClientRect()
      const view=document.querySelector('.lg-reader')
      const area=view.getBoundingClientRect()
      return { n:${n}, gap:b.gap,stale:b.stale,visible:b.visible,width:rect.width,height:rect.height,
        left:rect.left-area.left,top:rect.top-area.top,scrollTop:view.scrollTop,scrollHeight:view.scrollHeight,
        slots:document.querySelectorAll('.lg-page').length }
    })()`)
    await wait('deep page '+n,measure,12000)
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    const result=await measure()
    assert(result && result.slots<=5 && result.visible>0 && !result.stale && result.gap<=1)
    assert(Math.abs(result.width-2380)<=2 && Math.abs(result.height-3368)<=2)
    result.selected=await evaluate(`(() => {
      const sel=window.getSelection()
      const range=document.createRange()
      range.selectNodeContents(document.querySelector('[data-page="${n}"] .lg-text-layer'))
      sel.removeAllRanges()
      sel.addRange(range)
      const valid=sel.toString().includes('${mark}')
      sel.removeAllRanges()
      return valid
    })()`)
    assert.equal(result.selected,true)
    return result
  }
  const checkpoints=[await page(11750)]
  for(const n of [12000,1,6001,11999,12000,1]) {
    await evaluate("document.querySelector('.lg-page-capsule').click()")
    await wait('jump input',()=>evaluate("document.activeElement?.matches('.lg-reader-menu-input')"))
    await evaluate("document.activeElement.select()")
    await send('Input.insertText',{text:String(n)})
    assert.equal(await evaluate('document.activeElement.value'),String(n))
    const enter={key:'Enter',code:'Enter',windowsVirtualKeyCode:13}
    await send('Input.dispatchKeyEvent',{type:'rawKeyDown',...enter})
    await send('Input.dispatchKeyEvent',{type:'keyUp',...enter})
    checkpoints.push(await page(n))
  }
  return checkpoints
}
