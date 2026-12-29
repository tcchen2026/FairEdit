import { Entry, nameOf, Recent, RemotePage, remotePicker, Selection } from './client'
import { action, byId, element, label } from './dom'
import { entryIcon, fileIcon, icon, markBlockedEntry } from './icons'
import { FolderPages } from './pages'
import { remoteChoice, remoteJoin } from './Recent'
import { VirtualList } from './VirtualList'
import { ipad } from './ipad'

const button = (id: string) => byId<HTMLButtonElement>('picker-' + id)

export class RemotePicker {
  private dialog = byId<HTMLDialogElement>('remote-picker')
  private path = byId<HTMLInputElement>('picker-path')
  private hidden = byId<HTMLInputElement>('picker-hidden')
  private list = byId('picker-list')
  private rows = new VirtualList(this.list, ipad ? 44 : 30, (entry: Entry, i) => this.row(entry, i))
  private id = 0
  private borrowed = false
  private request = 0
  private timer = 0
  private selected = -1
  private dir = ''
  private prefix = ''
  private editing = false
  private loading = false
  private ready = false
  private pages = new FolderPages()
  private resolve?: (choice: Selection | null) => void

  constructor() {
    for (const id of ['picker-cancel', 'picker-close']) action(id, () => this.finish())
    this.dialog.oncancel = (event) => {
      event.preventDefault()
      this.finish()
    }
    action('picker-up', () => this.up())
    action('picker-go', () => this.navigate(this.path.value))
    action('picker-refresh', () => this.navigate(this.dir || '~'))
    action('picker-first', () => this.load(this.dir, this.prefix))
    action('picker-prev', () => this.move(-1))
    action('picker-next', () => this.move(1))
    action('picker-accept', () => this.accept())
    this.hidden.onchange = () => this.load(this.dir, this.prefix)
    this.path.oninput = () => {
      this.editing = true
      this.selected = -1
      this.request++
      this.loading = true
      this.render()
      clearTimeout(this.timer)
      this.timer = window.setTimeout(() => this.suggest(), 180)
    }
    this.dialog.onkeydown = (e) => this.key(e)
  }

  reserve() {
    return ++this.id
  }

  disconnected(id: number) {
    if (this.valid(id)) this.finish()
  }

  show(host: string, initial: string, recent: Recent[], bridge?: number) {
    if (this.dialog.open) return Promise.resolve(null)
    const id = bridge ?? this.reserve()
    this.borrowed = !!bridge
    this.ready = false
    this.path.disabled = true
    this.editing = false
    this.path.value = initial
    this.dir = ''
    this.prefix = ''
    this.pages = new FolderPages()
    byId('picker-host').textContent = host
    this.places(recent)
    this.dialog.showModal()
    this.loading = true
    this.render(bridge ? 'Loading…' : 'Connecting to ' + host + '…')
    return new Promise<Selection | null>((resolve) => {
      this.resolve = resolve
      const ready = bridge ? Promise.resolve() : remotePicker(id, 'start')
      void ready
        .then(() => {
          if (!this.valid(id)) {
            if (!bridge) void this.close(id)
            return
          }
          this.ready = true
          this.path.disabled = false
          for (const btn of byId('picker-places').querySelectorAll('button')) btn.disabled = false
          this.navigate(initial)
          if (ipad) this.list.focus({ preventScroll: true })
          else {
            this.path.focus()
            this.path.select()
          }
        })
        .catch((e) => {
          if (!this.valid(id)) return
          this.loading = false
          this.render(label(String(e)))
        })
    })
  }

  // A native dialog's close event is queued and can arrive after a quick reopen.
  private finish(choice: Selection | null = null) {
    if (!this.dialog.open) return
    clearTimeout(this.timer)
    this.request++
    this.ready = false
    this.dialog.close()
    if (!choice && !this.borrowed) void this.close(this.id)
    this.resolve?.(choice)
    this.resolve = undefined
  }

  async close(id: number) {
    await remotePicker(id, 'close').catch(() => {})
  }

  private valid(id: number) {
    return this.dialog.open && id === this.id
  }

  private places(recent: Recent[]) {
    const places = byId('picker-places')
    places.replaceChildren()
    places.scrollTop = 0
    const add = (title: string, path: string, symbol: Node, action: () => void) => {
      const btn = element('button')
      btn.append(symbol, element('span', '', label(title)))
      btn.title = label(path)
      btn.disabled = !this.ready
      btn.onclick = action
      places.append(btn)
    }
    add('Home', '~', icon('home', 16), () => this.navigate('~'))
    add('File system', '/', icon('folderOpen', 16), () => this.navigate('/'))
    const folders = recent.filter((r) => !r.file)
    if (folders.length) places.append(element('div', 'recent-heading', 'Recent folders'))
    for (const r of folders) add(nameOf(r.root), r.root, icon('folder', 16), () => this.navigate(r.root))
    const files = recent.filter((r) => r.file)
    if (files.length) places.append(element('div', 'recent-heading', 'Recent files'))
    for (const r of files) {
      const file = r.file!
      add(nameOf(file), remoteJoin(r.root, file), fileIcon(file), () => {
        this.finish({ ...remoteChoice(r), picker: this.id })
      })
    }
  }

  private navigate(path: string) {
    if (!this.ready) return
    this.editing = false
    this.path.value = path || '~'
    void this.load(this.path.value, '')
  }
  private up() {
    if (!this.dir || this.dir === '/') return
    this.navigate(this.dir.slice(0, this.dir.lastIndexOf('/')) || '/')
  }
  private suggest() {
    const value = this.path.value
    const slash = value.lastIndexOf('/')
    if (value === '~' || !value) return this.navigate('~')
    const root = slash === -1 ? '~' : value.slice(0, slash) || '/'
    void this.load(root, value.slice(slash + 1))
  }
  private async load(path: string, query: string, cursor = '') {
    if (!this.ready || !this.dialog.open) return
    clearTimeout(this.timer)
    const seq = ++this.request
    this.loading = true
    this.selected = -1
    if (!cursor) this.pages = new FolderPages()
    this.render()
    try {
      const page = await remotePicker<RemotePage>(this.id, 'list', {
        path,
        query,
        cursor,
        hidden: this.hidden.checked,
      })
      if (seq !== this.request || !this.dialog.open) return
      if (page.file) {
        if (this.editing) throw new Error('Enter the file path without a trailing slash.')
        this.choose(remoteJoin(page.dir, page.file), true)
        return
      }
      this.dir = page.dir
      this.prefix = query
      if (!this.editing) this.path.value = remoteJoin(this.dir, '')
      this.pages.append(page)
      this.list.scrollTop = 0
    } catch (e) {
      if (seq !== this.request) return
      this.pages.error = label(String(e))
    } finally {
      if (seq === this.request) {
        this.loading = false
        this.render()
      }
    }
  }
  private move(delta: -1 | 1) {
    if (this.loading) return
    if (this.pages.move(delta)) {
      this.list.scrollTop = 0
      this.selected = -1
      this.render()
    } else if (delta === 1 && this.pages.cursor) {
      void this.load(this.dir, this.prefix, this.pages.cursor)
    }
  }
  private choose(path: string, file: boolean) {
    this.finish({ path, picker: this.id, file })
  }
  private accept() {
    if (!this.ready || this.loading) return
    const entry = this.pages.current.entries[this.selected]
    if (entry && !entry.blocked) this.choose(remoteJoin(this.dir, entry.name), !entry.dir)
    else if (this.editing) this.navigate(this.path.value)
    else if (this.dir && !this.pages.error) this.choose(this.dir, false)
  }
  private select(i: number) {
    const old = this.selected
    this.selected = i
    document.getElementById('pick-row-' + old)?.setAttribute('aria-selected', 'false')
    document.getElementById('pick-row-' + i)?.setAttribute('aria-selected', 'true')
    this.rows.reveal(i)
    this.controls()
  }
  private activate(i: number) {
    const item = this.pages.current.entries[i]
    if (item?.blocked || !item || this.loading) return
    const path = remoteJoin(this.dir, item.name)
    if (item.dir) this.navigate(path)
    else this.choose(path, true)
  }
  private row(item: Entry, i: number) {
    const row = element('div', 'pick-row')
    row.setAttribute('role', 'option')
    row.id = 'pick-row-' + i
    row.setAttribute('aria-selected', String(this.selected === i))
    row.setAttribute('aria-disabled', String(!!item.blocked))
    row.title = label(item.name)
    row.append(item.dir ? icon('folder', 16) : entryIcon(item), element('span', '', label(item.name)))
    if (item.blocked) markBlockedEntry(row, item, remoteJoin(this.dir, item.name))
    if (item.dir) {
      const enter = element('button')
      enter.title = 'Enter folder'
      enter.tabIndex = -1
      enter.append(icon('collapsed', 15))
      enter.onclick = (e) => {
        e.stopPropagation()
        this.activate(i)
      }
      row.append(enter)
    }
    row.onclick = () => {
      if (item.blocked || this.loading) return
      this.list.focus({ preventScroll: true })
      this.select(i)
    }
    row.ondblclick = () => this.activate(i)
    return row
  }
  private controls() {
    const selected = this.pages.current.entries[this.selected]
    if (selected) this.list.setAttribute('aria-activedescendant', 'pick-row-' + this.selected)
    else this.list.removeAttribute('aria-activedescendant')
    const accept = button('accept')
    accept.textContent =
      selected && !selected.dir ? 'Open File' : this.editing && !selected ? 'Go to Path' : 'Open Folder'
    accept.disabled = !this.ready || this.loading || !!selected?.blocked || !!this.pages.error
    byId('picker-hint').textContent = selected
      ? label(selected.name)
      : this.editing
        ? 'Tab to complete · Enter to go'
        : 'Double-click a folder to browse'
  }
  private render(message = '') {
    const page = this.pages.current
    const entries = this.loading ? [] : page.entries
    this.rows.set(entries)
    const empty = byId('picker-empty')
    empty.hidden = !!entries.length
    empty.textContent =
      message ||
      this.pages.error ||
      (this.loading
        ? 'Loading…'
        : this.pages.next
          ? 'No matches on this page'
          : this.prefix
            ? 'No matching entries'
            : 'Empty folder')
    empty.classList.toggle('error', !!this.pages.error || (!this.ready && !this.loading))
    this.list.setAttribute('aria-busy', String(this.loading))
    byId('picker-status').textContent = this.pages.error
      ? 'Refresh to retry'
      : this.loading
        ? ''
        : entries.length +
          ' item' +
          (entries.length === 1 ? '' : 's') +
          (page.skipped ? ' · ' + page.skipped + ' skipped' : '')
    byId('picker-pages').hidden = !this.pages.paged
    byId('picker-page').textContent = 'Page ' + this.pages.number
    button('prev').disabled = this.loading || !this.pages.previous
    button('first').disabled = this.loading || this.pages.number === 1
    button('next').disabled = this.loading || !this.pages.next
    button('up').disabled = !this.dir || this.dir === '/'
    button('go').disabled = button('refresh').disabled = this.hidden.disabled = !this.ready
    this.controls()
  }
  private key(e: KeyboardEvent) {
    if (e.isComposing || !this.ready) return
    const rows = this.pages.current.entries
    const input = e.target === this.path
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
      this.path.focus()
      this.path.select()
    } else if (e.altKey && e.key === 'ArrowUp') this.up()
    else if (e.key === 'Enter' && input) this.navigate(this.path.value)
    else if (e.key === 'Tab' && !e.shiftKey && input && this.editing && !this.loading && rows.length) {
      const item = rows.find((r) => !r.blocked)
      if (!item) return
      this.path.value = remoteJoin(this.dir, item.name) + (item.dir ? '/' : '')
      if (item.dir) this.navigate(this.path.value)
      else this.suggest()
    } else if (input || e.target === this.list) {
      if (this.loading) return
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        (!input && ['Home', 'End', 'PageUp', 'PageDown'].includes(e.key))
      ) {
        if (!rows.length) return
        const step = e.key === 'ArrowUp' ? -1 : e.key === 'PageUp' ? -10 : e.key === 'PageDown' ? 10 : 1
        const i = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : this.selected + step
        this.list.focus()
        this.select(Math.max(0, Math.min(rows.length - 1, i)))
      } else if (!input && ['Backspace', 'ArrowLeft'].includes(e.key)) this.up()
      else if (!input && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) this.accept()
      else if (!input && ['ArrowRight', 'Enter'].includes(e.key)) this.activate(this.selected)
      else return
    } else return
    e.preventDefault()
  }
}
