import { listen, rpc, Hit, Location } from './client'
import { fileIcon } from './icons'
import { byId, element, action, label } from './dom'
import { VirtualList } from './VirtualList'

type Batch = {
  token: string
  items: Hit[]
  scanned: number
  partial: boolean
  skipped: number
  excluded: number
  done: boolean
}
export class SearchView {
  private input = byId<HTMLInputElement>('query')
  private encoding = byId<HTMLSelectElement>('search-encoding')
  private results = byId('results')
  private hits: Hit[] = []
  private list = new VirtualList(this.results, 47, (hit: Hit) => this.row(hit))
  private maxFileSize = 32 * 1024 * 1024
  private kind = 'text'
  private busy = false
  private token = ''
  private delay = 0
  private generation = 0
  private selection = -1
  private composing = false
  constructor(private open: (path: string, location: Location) => void) {
    this.input.addEventListener('compositionstart', () => {
      this.composing = true
      this.schedule()
    })
    this.input.addEventListener('compositionend', () => {
      this.composing = false
      this.schedule()
    })
    this.input.oninput = () => {
      if (!this.composing) this.schedule()
    }
    this.encoding.onchange = () => this.schedule()
    this.input.onkeydown = (e) => {
      if (e.isComposing || this.composing) return
      if (e.key === 'Escape') this.stop()
      if (e.key === 'Enter') {
        e.preventDefault()
        const hit = this.hits[Math.max(0, this.selection)]
        if (hit) this.open(hit.path, hit)
        else if (this.delay || !this.busy) this.schedule(0)
      }
      if (this.hits.length && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        this.selection = Math.min(
          this.hits.length - 1,
          Math.max(0, this.selection + (e.key === 'ArrowDown' ? 1 : -1)),
        )
        this.list.reveal(this.selection)
        this.list.refresh()
      }
    }
    action('search-stop', () => this.stop())
    action('search-refresh', () => this.refresh())
    action('contents', () => this.focus('text'))
    action('filenames', () => this.focus('name'))
    action('search-hex', () => this.focus('hex'))
    for (const id of ['sensitive', 'regex']) {
      action(id, () => {
        const btn = byId(id)
        btn.setAttribute('aria-pressed', String(btn.classList.toggle('on')))
        this.options()
        this.schedule()
      })
    }
    listen<Batch>('search', (b) => {
      if (!this.token || b.token !== this.token || !this.busy) return
      if (this.hits.length + b.items.length > 1000) {
        this.stop()
        return
      }
      if (this.kind === 'hex') for (const hit of b.items) hit.hex = true
      this.hits.push(...b.items)
      if (b.items.length) this.list.grow()
      const count = this.hits.length.toLocaleString('en-US')
      const state = b.done ? count + (this.hits.length === 1 ? ' result' : ' results') : 'Searching…'
      const detail = [
        state,
        b.partial ? 'Partial' : '',
        b.scanned.toLocaleString('en-US') + (b.scanned === 1 ? ' file' : ' files'),
        b.skipped ? b.skipped + ' skipped' : '',
        b.excluded ? b.excluded + ' excluded' : '',
      ]
      this.progress(!b.done, detail.filter(Boolean).join(' · '))
    })
  }
  private row(item: Hit) {
    const btn = element('button', 'hit')
    btn.classList.toggle('selected', this.hits[this.selection] === item)
    btn.title = label(item.path)
    const text = element('span')
    const position = item.hex ? '0x' + item.offset?.toString(16).toUpperCase() : item.line
    text.append(element('strong', '', label(item.path) + (position ? ' · ' + position : '')))
    if (item.text) text.append(element('code', '', label(item.text)))
    btn.append(fileIcon(item.path), text)
    btn.onclick = () => this.open(item.path, item)
    return btn
  }
  private clear() {
    this.selection = -1
    this.results.scrollTop = 0
    this.hits = []
    this.list.set(this.hits, this.kind === 'name' ? 29 : 47)
  }
  reset() {
    this.generation++
    this.composing = false
    this.input.value = ''
    this.clear()
    this.token = ''
    clearTimeout(this.delay)
    this.delay = 0
    this.progress(false, '')
  }
  private progress(busy: boolean, message: string) {
    this.busy = busy
    byId('search-stop').hidden = !busy
    byId('search-summary').textContent = message
  }
  stop() {
    this.generation++
    if (!this.busy) return
    const token = this.token
    clearTimeout(this.delay)
    this.token = ''
    this.progress(false, 'Stopped')
    if (!this.delay) void rpc('cancelSearch', { token }).catch(() => {})
    this.delay = 0
  }
  limit(maxFileSize: number) {
    if (this.maxFileSize === maxFileSize) return
    this.maxFileSize = maxFileSize
    if (this.kind !== 'name' && this.input.value && !byId('search-panel').hidden) this.schedule()
  }
  private options() {
    this.encoding.hidden = this.kind !== 'text' || !byId('regex').classList.contains('on')
    byId('search-hex').hidden = !this.encoding.hidden
    byId('sensitive').hidden = byId('regex').hidden = this.kind === 'hex'
  }
  async refresh() {
    this.stop()
    const revision = this.generation
    try {
      await rpc('clearSearchCache')
      if (revision === this.generation) this.schedule(0)
    } catch (e) {
      if (revision === this.generation) this.progress(false, String(e))
    }
  }
  focus(kind = this.kind) {
    const restart = kind !== this.kind || byId('search-summary').textContent === 'Stopped'
    this.kind = kind
    this.options()
    byId('contents').classList.toggle('on', kind === 'text')
    byId('filenames').classList.toggle('on', kind === 'name')
    byId('search-hex').classList.toggle('on', kind === 'hex')
    this.input.placeholder =
      kind === 'name' ? 'File name' : kind === 'hex' ? 'Hex bytes, e.g. 46 61 69 72' : 'Search in files'
    this.input.focus()
    this.input.select()
    if (restart) this.schedule()
  }
  private schedule(delay = 200) {
    this.stop()
    this.clear()
    const query = this.input.value
    if (this.composing || !query) {
      this.progress(false, '')
      return
    }
    this.progress(true, 'Searching…')
    const token = (this.token = String(this.generation))
    const start = () => {
      this.delay = 0
      rpc('search', {
        query,
        maxFileSize: this.maxFileSize,
        encoding: this.encoding.hidden ? 'UTF-8' : this.encoding.value,
        caseSensitive: byId('sensitive').classList.contains('on'),
        regex: this.kind !== 'hex' && byId('regex').classList.contains('on'),
        hex: this.kind === 'hex',
        kind: this.kind,
        token,
      }).catch((e) => {
        if (token === this.token) this.progress(false, String(e))
      })
    }
    if (delay) this.delay = window.setTimeout(start, delay)
    else start()
  }
}
