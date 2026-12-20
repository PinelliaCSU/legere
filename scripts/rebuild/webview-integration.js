// A complete release-WebView journey using only public events, UI and IPC.
// The synthetic book is already published while a different book is indexing.
(async () => {
  const $ = selector => document.querySelector(selector)
  const all = selector => Array.from(document.querySelectorAll(selector))
  const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
  const check = (test, label) => { if (!test) throw Error(label) }
  const until = async (label, test, ms = 7000) => {
    const end = performance.now() + ms
    do {
      const found = test()
      if (found) return found
      await tick()
    } while (performance.now() < end)
    throw Error('Timeout ' + label + ' page=' + page() + ' results=' + all('.lg-search-results button').length +
      ' highlights=' + all('[data-active-hit]').length + ' status=' + ($('.lg-query-status')?.textContent ?? ''))
  }
  const button = async selector => (await until(selector, () => $(selector))).click()
  const key = (key, ctrlKey=false, target=document) => target.dispatchEvent(
    new KeyboardEvent('keydown', {key,ctrlKey,bubbles:true,cancelable:true}))
  const input = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value)
    field.dispatchEvent(new Event('input',{bubbles:true}))
    key('Enter',false,field)
  }
  const page = () => Number($('.lg-page-capsule b')?.textContent)
  const view = n => {
    const host = $('.lg-reader')?.getBoundingClientRect()
    return page() === n && all('[data-page="'+n+'"] canvas').some(c => {
      const b = c.getBoundingClientRect()
      return c.width && b.bottom > host.top && b.top < host.bottom && b.left < host.right && b.right > host.left
    })
  }
  const show = n => until('open ' + n, () => view(n))
  const status = () => window.__TAURI_INTERNALS__.invoke('index_status')
  const span = (n, needle) => all('[data-page="'+n+'"] .lg-text-layer span').find(el => el.textContent.includes(needle))
  const global = async (token, n) => {
    key('k',true)
    const field = await until('Ctrl+K', () => $('.lg-query input'))
    input(field,token)
    const hit = await until('global hit ' + n, () => all('.lg-search-results button')
      .find(el => el.querySelector('.lg-query-page')?.textContent === '第 '+n+' 页'))
    hit.click()
    await show(n)
  }
  const t = performance.now()
  const report = {}
  const mark = name => { report[name] = Math.round(performance.now()-t) }
  await until('home art', () => $('.lg-home-pattern svg use') && $('.lg-home-ring'))
  const initial = $('.lg-shelf-title').textContent
  const art = $('.lg-home-pattern svg').innerHTML
  await button('.lg-shelf-nav [aria-label="下一本"]')
  await until('carousel', () => $('.lg-shelf-title').textContent !== initial && $('.lg-home-pattern svg').innerHTML !== art)
  mark('carousel')
  await button('.lg-lastread button')
  await show(105)
  report.indexWhileReading = (await status()).running === 1
  mark('homeToBook')
  await global('DEEPANCHOR',900)
  mark('globalTo900')
  const start = await until('first text', () => span(900,'DEEPANCHOR'))
  const end = await until('next page text', () => span(901,'P0901'))
  const selection = getSelection()
  selection.setBaseAndExtent(start.firstChild,0,end.firstChild,end.firstChild.length)
  const selected = selection.toString()
  check(selected.includes('DEEPANCHOR') && selected.includes('P0901') && selected.includes('COMMONMARK'),'cross-page copy')
  key('+',true)
  await tick()
  await tick()
  const after = selection.toString()
  check(after === selected, 'selection changed after zoom ' + JSON.stringify({
    length:[selected.length,after.length], spaces:[selected, after].map(s => s.split(/\s+/).length),
    placeholder:[selected.includes('加载中'),after.includes('加载中')],
    anchor:selection.anchorNode?.isConnected,focus:selection.focusNode?.isConnected,
    sameWords:selected.replace(/\s/g,'') === after.replace(/\s/g,''),
  }))
  selection.removeAllRanges()
  $('.lg-reader').scrollLeft = 120
  await until('pan',() => $('.lg-reader').scrollLeft > 0)
  mark('selectedAndPanned')
  key('f',true)
  const field = await until('Ctrl+F',() => $('.lg-docsearch input'))
  input(field,'END1199')
  await show(1199)
  await until('visible highlighter',() => {
    const b = $('[data-page="1199"] [data-active-hit]')?.getBoundingClientRect()
    const top = $('.lg-docsearch.is-compact')?.getBoundingClientRect().bottom ?? 0
    const reader = $('.lg-reader').getBoundingClientRect()
    return b && b.bottom > Math.max(top, reader.top) && b.top < reader.bottom &&
      b.left < reader.right && b.right > reader.left
  })
  await until('active result excerpt', () =>
    $('.lg-docsearch-list [aria-current="true"] mark')?.textContent === 'END1199')
  key('Escape',false,field)
  await until('close search',() => !$('.lg-docsearch') && document.activeElement === $('.lg-reader'))
  mark('found1199')
  key('b')
  await button('[aria-label="书签"] .lg-btn-primary')
  await until('added bookmark',() => $('.lg-bookmark-go'))
  const editNote = async note => {
    await button('.lg-bookmark [title="编辑标题与备注"]')
    const field = await until('bookmark note', () => all('.lg-bookmark-input')[1])
    input(field,note)
    await until('committed note', () => $('.lg-bookmark-go') && ($('.lg-bookmark-note')?.textContent ?? '') === note)
  }
  await editNote('Synthetic note')
  await editNote('')
  report.noteCleared = true
  key('Escape')
  await until('close bookmarks',() => !$('.lg-drawer'))
  key('t')
  const target = await until('outline',() => all('.lg-outline li button').find(b => b.textContent.includes('p901')))
  target.click()
  await show(901)
  key('Escape')
  await until('close outline',() => !$('.lg-drawer'))
  key('m')
  await until('single-page', () => all('.lg-page').length === 1)
  key('ArrowRight')
  await show(902)
  key('ArrowLeft')
  await show(901)
  key('m')
  await until('continuous mode', () => all('.lg-page').length > 1)
  key('b')
  await button('.lg-bookmark-go')
  await show(1199)
  if ($('.lg-drawer')) key('Escape')
  mark('bookmarksOutlineAndModes')
  await global('BOOKLET',1)
  await until('different book',() => span(1,'BOOKLET'))
  await button('[aria-label="阅读历史"]')
  await button('.lg-history-panel button')
  await show(1199)
  mark('history')
  key('Escape')
  await until('exit',() => !$('.lg-reader') && $('.lg-header'))
  const route = label => all('.lg-nav button').find(b => b.textContent === label).click()
  route('设置')
  await until('settings',() => $('#home-pattern'))
  for (const theme of ['dark','light','paper']) {
    all('.lg-theme-choices button').find(b => b.textContent === theme).click()
    await until('theme '+theme,() => document.documentElement.dataset.theme === theme)
  }
  await button('#home-pattern')
  route('主页')
  await until('disable pattern',() => $('.lg-home-stage') && !$('.lg-home-pattern'))
  route('设置')
  await button('#home-pattern')
  route('主页')
  await until('enable pattern',() => $('.lg-home-pattern svg use'))
  await button('.lg-lastread button')
  await show(1199)
  mark('settingsAndResume')
  return report
})()
