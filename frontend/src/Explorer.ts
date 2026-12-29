import { disconnected, Entry, GitInfo, join, listen, nameOf, parentOf, Page, rpc, Workspace } from './client'
import { contextMenu, type Item } from './Menu'
import type { FileActions } from './FileActions'
import { FolderPages } from './pages'
import { VirtualList } from './VirtualList'
import { byId, element, label, report } from './dom'
import { entryIcon, icon, markBlockedEntry } from './icons'
import { ipad } from './ipad'

type Row = { path: string; depth: number; entry?: Entry; message?: string; navigate?: -1 | 0 | 1 }
const rowHeight = ipad ? 42 : 24

export class Explorer {
  private tree = new Map<string, FolderPages>()
  private expanded = true
  private manual = new Set<string>()
  private view = byId('tree')
  private list = new VirtualList(this.view, rowHeight, (row: Row, i) => this.row(row, i))
  private loading = new Map<string, number>()
  private seq = 0
  private subscription = 0
  private watchKey = ''
  private ws?: Workspace
  private rows: Row[] = []
  private active = ''
  private revealing?: string
  private git: GitInfo = { available: false }
  private focusRow = -1
  private pending = new Map<string, string | undefined>()
  private inflight = 0
  constructor(
    private open: (path: string, keep: boolean) => void,
    private actions: FileActions,
    onChange: () => void,
  ) {
    this.view.onkeydown = (e) => this.handleKey(e)
    this.view.oncontextmenu = byId('root-row').oncontextmenu = (e) => this.menu(e, '.')
    byId('root-row').onclick = () => {
      this.expanded = !this.expanded
      this.rebuild()
    }
    byId('collapse').onclick = () => this.collapse()
    listen<Record<string, boolean>>('directories', (changes) => {
      for (const [path, paused] of Object.entries(changes)) {
        const d = this.tree.get(path)
        if (!d && path !== parentOf(this.active)) continue
        if (paused || d?.paged) this.manual.add(path)
        else if (d) this.pending.set(path, undefined)
      }
      this.processQueue()
      this.rebuild()
      onChange()
    })
  }
  collapse() {
    this.revealing = undefined
    for (const p of this.tree.keys()) if (p !== '.') this.prune(p)
    this.rebuild()
  }
  setWorkspace(ws: Workspace) {
    this.revealing = undefined
    this.ws = ws
    this.expanded = true
    this.active = ''
    this.focusRow = -1
    this.loading.clear()
    this.tree.clear()
    this.manual.clear()
    this.pending.clear()
    this.git = { available: false }
    this.watchKey = ''
    this.subscription++
    byId('empty-folder').hidden = true
    byId('root-name').textContent = ws.only ? 'Open file' : label(ws.name)
    byId('root-row').title = ws.root
    this.view.scrollTop = 0
    if (!ws.only) this.load('.')
    this.rebuild()
  }
  reconnect(ws: Workspace) {
    this.ws = ws
    this.watchKey = ''
    this.subscription++
    this.loading.clear()
    this.pending.clear()
    this.refresh()
    this.watch()
  }
  setActive(path: string) {
    this.revealing = undefined
    this.active = path
    this.focusRow = this.rows.findIndex((r) => r.entry && r.path === path)
    this.list.refresh()
    this.watch()
  }
  setGit(info: GitInfo) {
    this.git = info
    this.list.refresh()
  }
  known(name: string) {
    return this.tree.get('.')?.current.entries.some((e) => e.name === name && !e.blocked) ?? false
  }
  reveal(path: string) {
    this.expanded = true
    this.revealing = path
    this.rebuild()
  }
  // Load just the ancestors needed for the requested folder. Never walk a
  // paged directory looking for an entry beyond the page on screen.
  private revealFolder(target: string) {
    let parent = '.'
    for (const name of target.split('/')) {
      const folder = this.tree.get(parent)
      if (folder?.loading) return
      const next = join(parent, name)
      const index = this.rows.findIndex((row) => row.entry?.dir && row.path === next)
      if (index < 0) {
        this.revealing = undefined
        return report(
          folder?.paged
            ? 'Folder is outside the current Explorer page.'
            : 'Refresh Explorer to see this folder.',
        )
      }
      if (next === target) {
        this.revealing = undefined
        this.focusRow = index
        this.list.refresh()
        this.list.reveal(index)
        this.view.focus({ preventScroll: true })
      }
      if (!this.tree.has(next)) {
        if (this.tree.size >= 64) this.revealing = undefined
        return this.load(next)
      }
      parent = next
    }
  }
  refresh() {
    if (!this.ws || this.ws.only) return
    for (const path of this.tree.keys()) this.pending.set(path, undefined)
    this.processQueue()
  }
  private processQueue() {
    for (const [p, cursor] of this.pending) {
      if (this.inflight >= 3) return
      if (this.loading.has(p)) continue
      this.pending.delete(p)
      if (this.tree.has(p)) this.load(p, cursor)
    }
  }
  private load(path: string, cursor?: string) {
    if (!this.ws || this.ws.only) return
    if (!this.tree.has(path) && this.tree.size >= 64) {
      report('Collapse a folder before expanding more.')
      return
    }
    if (this.loading.has(path)) return
    const prior = this.tree.get(path)
    const folder = prior || new FolderPages()
    if (this.inflight >= 4) {
      this.pending.set(path, cursor)
      if (!prior) {
        folder.loading = true
        this.tree.set(path, folder)
        this.rebuild()
      }
      return
    }
    this.inflight++
    const id = ++this.seq
    this.loading.set(path, id)
    folder.loading = true
    this.tree.set(path, folder)
    if (!prior || folder.paged) this.rebuild()
    rpc<Page>('list', { path, cursor })
      .then((page) => {
        if (this.loading.get(path) !== id) return
        const result = cursor ? folder : new FolderPages()
        result.append(page)
        this.tree.set(path, result)
        this.pruneMissing(path, page)
      })
      .catch((e) => {
        if (this.loading.get(path) === id) {
          folder.error = String(e)
          if (folder.paged) report(e)
        }
      })
      .finally(() => {
        this.inflight--
        if (this.loading.get(path) === id) {
          this.loading.delete(path)
          folder.loading = false
          this.rebuild()
        }
        this.processQueue()
      })
  }
  private pruneMissing(path: string, page: Page) {
    const visible = new Set(page.entries.filter((e) => e.dir).map((e) => join(path, e.name)))
    for (const sub of this.tree.keys()) {
      if (sub !== path && parentOf(sub) === path && !visible.has(sub)) this.prune(sub)
    }
  }

  private prune(path: string) {
    for (const p of this.tree.keys()) {
      if (p !== path && !p.startsWith(path + '/')) continue
      const cursor = this.tree.get(p)?.cursor
      if (cursor) void rpc('release', { cursor }).catch(() => {})
      this.tree.delete(p)
      this.loading.delete(p)
      this.pending.delete(p)
    }
  }
  watch() {
    if (!this.ws || this.ws.only || disconnected()) return
    const targets = new Set<string>()
    if (this.active) targets.add(parentOf(this.active))
    if (!byId('side').hidden && !byId('git-panel').hidden) targets.add('.')
    if (this.expanded && !byId('side').hidden && !byId('explorer').hidden) {
      for (const [path, folder] of this.tree) if (!folder.paged) targets.add(path)
    }
    const dirs = [...targets]
    const key = JSON.stringify(dirs)
    if (key === this.watchKey) return
    this.watchKey = key
    const id = ++this.subscription
    rpc<string[]>('watch', { paths: dirs, sequence: id })
      .then((manual) => {
        if (this.subscription !== id) return
        this.manual = new Set(manual)
        this.rebuild()
      })
      .catch(report)
  }
  private visit(path: string, depth: number) {
    const d = this.tree.get(path)
    if (!d) return
    const { entries, skipped } = d.current
    if (d.paged) {
      this.rows.push({ path, depth, message: 'Page ' + d.number + ' · Directory order' })
      if (d.previous) this.rows.push({ path, depth, message: 'Previous page', navigate: -1 })
      if (d.number > 2) this.rows.push({ path, depth, message: 'Back to first page', navigate: 0 })
    }
    for (const e of entries) {
      const p = join(path, e.name)
      this.rows.push({ path: p, depth, entry: e })
      if (e.dir && depth < 64) this.visit(p, depth + 1)
    }
    if (!entries.length && !d.paged)
      this.rows.push({ path, depth, message: d.error || (d.loading ? 'Loading…' : 'Empty folder') })
    if (d.next) this.rows.push({ path, depth, message: d.loading ? 'Loading…' : 'Next page', navigate: 1 })
    if (skipped) this.rows.push({ path, depth, message: skipped + ' invalid file names skipped' })
  }
  private rebuild() {
    const focused = this.rows[this.focusRow]
    this.rows = []
    const root = byId('root-row')
    root.setAttribute('aria-expanded', String(this.expanded))
    root.querySelector('svg')?.remove()
    root.prepend(icon(this.expanded ? 'expanded' : 'collapsed'))
    byId('manual').hidden = !this.manual.has('.') && !this.tree.get('.')?.paged
    if (this.expanded) {
      if (this.ws?.only) this.rows.push({ path: this.ws.only, depth: 0, entry: { name: this.ws.only } })
      else this.visit('.', 0)
    }
    // A watch refresh can insert or remove siblings before the focused row.
    // F2 and Delete must never switch to the new occupant of its old index.
    if (focused) {
      this.focusRow = this.rows.findIndex(
        (row) =>
          row.path === focused.path && !!row.entry === !!focused.entry && row.navigate === focused.navigate,
      )
    } else if (this.active) this.focusRow = this.rows.findIndex((r) => r.entry && r.path === this.active)
    this.list.set(this.rows)
    this.watch()
    if (this.revealing) this.revealFolder(this.revealing)
  }
  private activate(i: number, keep = false) {
    this.revealing = undefined
    const row = this.rows[i]
    if (!row) return
    const { entry, path, navigate } = row
    if (entry?.blocked) return
    if (!entry) {
      const folder = this.tree.get(path)
      if (navigate !== undefined && folder && !folder.loading) {
        const pos = this.rows.findIndex((r) => r.path === path && r.entry?.dir)
        this.focusRow = pos + 1
        if (navigate !== 0 && folder.move(navigate)) {
          this.pruneMissing(path, folder.current)
          this.rebuild()
        } else if (navigate !== -1) this.load(path, navigate ? folder.cursor : undefined)
        this.view.scrollTop = Math.max(0, pos * rowHeight)
      }
    } else if (entry.dir) {
      if (this.tree.has(path)) {
        this.prune(path)
        this.rebuild()
      } else this.load(path)
    } else this.open(path, keep)
  }
  private menu(e: MouseEvent, path: string, entry?: Entry) {
    e.preventDefault()
    e.stopPropagation()
    if (!this.ws || entry?.blocked || (this.ws.only && (!entry || !this.ws.remote))) return
    const items: Item[] = this.actions.items(path, entry)
    if (!this.ws.only) items.push(['Refresh', () => this.refresh(), 'F5'])
    contextMenu(items, e.clientX, e.clientY, this.view)
  }
  private handleKey(e: KeyboardEvent) {
    if (!this.rows.length) return
    const row = this.rows[this.focusRow]
    if (
      (e.key === 'F2' || e.key === 'Delete') &&
      row?.entry &&
      !row.entry.blocked &&
      this.ws &&
      !this.ws.only
    ) {
      if (e.key === 'F2') void this.actions.rename(row.path, false)
      else void this.actions.remove(row.path)
    } else if (e.key === 'Enter') this.activate(this.focusRow)
    else if (e.key === 'ArrowRight' && row?.entry?.dir && !this.tree.has(row.path))
      this.activate(this.focusRow)
    else if (e.key === 'ArrowLeft' && row?.entry?.dir && this.tree.has(row.path)) this.activate(this.focusRow)
    else {
      let i = this.focusRow
      switch (e.key) {
        case 'Home':
          i = 0
          break
        case 'End':
          i = this.rows.length - 1
          break
        case 'ArrowLeft':
          i = this.rows.findIndex((r) => r.path === parentOf(row?.path ?? '.'))
          break
        case 'ArrowUp':
          i--
          break
        case 'ArrowRight':
        case 'ArrowDown':
          i++
          break
        case 'PageUp':
          i -= Math.floor(this.view.clientHeight / rowHeight)
          break
        case 'PageDown':
          i += Math.floor(this.view.clientHeight / rowHeight)
          break
        default:
          return
      }
      this.focusRow = Math.max(0, Math.min(this.rows.length - 1, i))
      this.list.reveal(this.focusRow)
      this.list.refresh()
    }
    e.preventDefault()
  }
  private row(item: Row, i: number) {
    const { entry: child, depth, message, path, navigate } = item
    const flags = this.git.files
    const flag = flags && Object.hasOwn(flags, path) ? flags[path] : undefined
    const row = element('button', 'treeRow')
    row.tabIndex = -1
    row.style.paddingLeft = 9 + 14 * depth + 'px'
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-level', String(depth + 1))
    row.classList.toggle('selected', path === this.active)
    row.classList.toggle('focused', i === this.focusRow)
    row.classList.toggle('note', !child)
    row.title = this.manual.has(path) || this.tree.get(path)?.paged ? path + ' · Manual refresh' : path
    row.disabled = !!child?.blocked || (!child && (navigate === undefined || !!this.tree.get(path)?.loading))
    if (child?.dir) {
      const opened = this.tree.has(path)
      row.setAttribute('aria-expanded', String(opened))
      const folder = icon(opened ? 'folderOpen' : 'folder')
      folder.classList.add('folder')
      row.append(icon(opened ? 'expanded' : 'collapsed'), folder)
    } else {
      row.append(element('i'))
      if (child) row.append(entryIcon(child))
    }
    const status = flag ? ' state-' + flag.trim().at(-1) : ''
    row.append(element('span', 'treeName' + status, child ? label(nameOf(path)) : message))
    if (child?.blocked) markBlockedEntry(row, child, path)
    if (child?.dir && (this.manual.has(path) || this.tree.get(path)?.paged)) row.append(icon('hourglass', 13))
    if (flag) row.append(element('span', 'gitFlag' + status, flag.trim()))
    if (child)
      row.oncontextmenu = (e) => {
        this.focusRow = i
        this.menu(e, path, child)
      }
    row.onclick = (e) => {
      this.view.focus({ preventScroll: true })
      this.focusRow = i
      this.activate(i, e.detail === 2)
    }
    return row
  }
}
