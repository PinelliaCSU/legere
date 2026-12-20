// The browser suite exercises client behaviour. Rust search/index tests use
// separate databases. These IPC replies are deliberately deterministic.
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { progress } from './driver.jsx'

const page = (rows, offset, limit) => ({ items: rows.slice(offset, offset + limit), offset, limit, total: rows.length })
const rootFixtures = [1, 2].map(id => ({
  id, displayName: 'Root ' + id, path: '/example/' + id, enabled: true,
  createdAt: '2026-01-01T00:00:00Z', lastScannedAt: null,
}))
function documentRow(n, shelfSize) {
  const index = n <= 2001 ? n : n - 2001
  const shelf = 'shelf-' + String(Math.ceil(index / shelfSize)).padStart(2, '0')
  const fileName = 'book-' + String(index).padStart(4, '0') + '.pdf'
  return {
    id: n, libraryRootId: n <= 2001 ? 1 : 2, fileName, relPath: shelf + '/' + fileName,
    sizeBytes: n === 1 ? 824227 : 8469, mtimeMs: 1577836800000, pageCount: n === 1 ? 1200 : 12,
    pdfTitle: 'Volume ' + n, pdfAuthor: null, metaState: 'ok', textState: 'indexed',
    lastOpenedAt: n <= 2 ? '2026-01-0' + (3 - n) + 'T00:00:00Z' : null,
    hasProgress: n <= 2, progressPage: n <= 2 ? n + 2 : null,
  }
}

export function library(activeDocumentId, shelfSize = 100) {
  const roots = rootFixtures.map(root => ({ ...root }))
  const replies = Object.create(null)
  const docs = Array.from({ length: 2004 }, (_, i) => documentRow(i + 1, shelfSize))
  const recent = [1, 2]
  const settings = { 'reader.lastDocumentId': String(activeDocumentId || '') }
  const saved = new Map([1, 2].map(id => [id, { ...progress('continuous', id + 2, 1.5), documentId: id }]))
  const bookmarks = []
  const pauses = []
  const commands = []
  const stale = Promise.withResolvers()
  const state = { snapshot: 'snapshot-1', readerPaused: false }
  const find = id => docs[id - 1]
  const index = {
    workerOwner: 'local',
    paused: false, manualPaused: false, workers: 1, queued: 74, running: 1, documentsIndexed: 1929,
    documentsPending: 75, documentsFailed: 0, documentsNoText: 0,
    current: { documentId: 999, pageNo: 1, totalPages: 12 },
  }
  mockWindows('main')
  mockIPC(async (cmd, args) => {
    commands.push([cmd, args])
    if (replies[cmd]) return replies[cmd](args)
    switch (cmd) {
      case 'ping': return { ok: true, version: '1.4.0' }
      case 'settings_get_all': return { ...settings }
      case 'settings_set': settings[args.key] = args.value; return
      case 'index_status': return { ...index }
      case 'index_pause':
        pauses.push(args)
        if (args.source === 'reader') state.readerPaused = args.paused
        else if (args.source === 'manual' || args.source == null) {
          if (index.workerOwner !== 'local') throw { code: 'E_BUSY', message: '请在管理索引的 Legere 窗口中操作', retriable: true }
          index.manualPaused = args.paused
        } else throw { code: 'E_INVALID_ARG', message: '未知暂停来源', retriable: false }
        index.paused = index.workerOwner === 'local' && (index.manualPaused || state.readerPaused)
        return
      case 'library_root_list': return roots.map(root => ({ ...root }))
      case 'library_resume': return {
        latest: { ...find(recent[0]) },
        activeDocumentId: Number(settings['reader.lastDocumentId']) || null,
      }
      case 'library_directory': {
        const { rootId, path, offset, limit } = args.query
        const folders = rootId == null ? roots.map(r => ({
          rootId: r.id, path: '', name: r.displayName, docCount: r.id === 1 ? 2001 : 3, hasChildren: true,
        })) : path ? [] : Array.from({ length: Math.ceil((rootId === 1 ? 2001 : 3) / shelfSize) }, (_, i) => {
          const name = 'shelf-' + String(i + 1).padStart(2, '0')
          const count = Math.min(shelfSize, (rootId === 1 ? 2001 : 3) - i * shelfSize)
          return { rootId, path: name, name, docCount: count, hasChildren: false }
        })
        return { ...page(folders, offset, limit), documents: folders.reduce((n, folder) => n + folder.docCount, 0) }
      }
      case 'document_recent':
        return [...recent.map(find), ...docs.filter(row => !recent.includes(row.id))].slice(0, args.limit)
      case 'document_list': {
        const { rootIds, folder, text, offset, limit } = args.query
        const rows = docs.filter(row => (!rootIds?.length || rootIds.includes(row.libraryRootId))
          && (!folder || row.relPath.startsWith(folder + '/'))
          && (!text || row.fileName.includes(text) || row.pdfTitle.includes(text)))
        rows.sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id - b.id)
        return page(rows, offset, limit)
      }
      case 'document_get': return { ...find(args.id), progress: saved.get(args.id) ?? null }
      case 'document_touch_opened':
        if (recent.includes(args.id)) recent.splice(recent.indexOf(args.id), 1)
        recent.unshift(args.id)
        find(args.id).lastOpenedAt = new Date().toISOString()
        return
      case 'document_url': return {
        url: location.origin + (args.id === 1 ? '/reader/mixed-1200.pdf' : '/reader/short-12.pdf'),
        sizeBytes: find(args.id).sizeBytes, pageCount: find(args.id).pageCount, fileName: find(args.id).fileName,
      }
      case 'document_reading_history': return recent.filter(id => id !== args.currentId).slice(0, 5).map(find)
      case 'progress_get': return saved.get(args.documentId) ?? null
      case 'progress_save': {
        const { documentId, pageNo } = args.progress
        saved.set(documentId, args.progress)
        Object.assign(find(documentId), { hasProgress: true, progressPage: pageNo })
        return
      }
      case 'bookmark_list': return bookmarks.filter(b => b.documentId === args.documentId)
      case 'bookmark_create': {
        const item = { id: bookmarks.length + 1, ...args }
        bookmarks.push(item)
        return item
      }
      case 'search_global_count': return args.params.query === 'COMMONMARK' ? { documents: 2004, pages: 2004 } : { documents: 1, pages: 1 }
      case 'search_global': {
        const { query, documentOffset: offset, documentLimit: limit } = args.params
        if (query === 'STALE') await stale.promise
        const rows = query === 'COMMONMARK' ? docs : [find(query === 'STALE' ? 2 : 1)]
        const hitCount = query === 'COMMONMARK' ? 3 : 1
        const items = rows.slice(offset, offset + limit).map(doc => ({
          document: doc,
          hitCount,
          hits: Array.from({ length: hitCount }, (_, i) => ({
            pageNo: query === 'DEEPANCHOR' ? 900 : i + 1, ranges: [[0, query.length]], snippet: query,
          })),
        }))
        return { items, snapshot: state.snapshot, offset, limit, totalDocuments: rows.length, tookMs: 1 }
      }
    }
  }, { shouldMockEvents: true })
  return { settings, saved, pauses, bookmarks, commands, state, stale, index, roots, replies }
}
