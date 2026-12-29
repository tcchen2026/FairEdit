import { disconnected, rpc, sizeLabel } from './client'
import type { Doc } from './editor'
import { decodePage, Row, page, hex, wrap, rowIndex, tailWindow, windowStart } from './rows'
import { VirtualList } from './VirtualList'
import { contextMenu, type Item } from './Menu'
import { copyText } from './clipboard'
import { icon } from './icons'
import { byId, element, label, report } from './dom'

function marked(node: HTMLElement, text: string, from: number, to: number) {
  if (from >= to || from >= text.length || to <= 0) {
    node.textContent = text
    return
  }
  const a = Math.max(0, from)
  node.append(text.slice(0, a), element('mark', '', text.slice(a, to)), text.slice(to))
}

export class Reader {
  private size: number
  private binary: boolean
  private rows: Row[] = []
  private start: number
  private cursor: number
  private digits: number
  private height: number
  private seq = 0
  private resume = 0
  private last = 0
  private busy = false
  private timer = 0
  private followTimer = 0
  private followButton = element('button', 'follow', 'Follow End')
  private followNote = element('span', 'follow-note')
  private endTop = 0
  private resize = new ResizeObserver(() => this.pinEnd())
  private asHex: boolean
  private body = element('div', 'readerContent')
  private list: VirtualList<Row>
  private buffer: Uint8Array = new Uint8Array()
  private base = 0
  private selected = -1
  private match = 0
  private slider = element('input')
  private address = element('input')
  private query = element('input')
  private toolbar = element('div', 'readerTools')
  private prev: HTMLButtonElement
  private next: HTMLButtonElement
  private findNext: HTMLButtonElement
  private title = element('div', 'hexTitle')
  constructor(
    private doc: Doc,
    font: number,
    private changed: () => void,
    matchLength = 0,
  ) {
    this.size = Number(doc.size)
    this.binary = this.asHex = doc.mode === 'hex'
    this.digits = Math.max(8, hex(this.size, 1).length)
    this.height = font + 8
    this.start = doc.bom
    this.cursor = doc.anchor ?? doc.bom
    this.toolbar.append(icon('lock', 13), this.binary ? 'Hex View' : 'Large File')
    this.button('first', 'Start (Ctrl+Home)', () => this.seek(0))
    this.prev = this.button('left', 'Previous Page', () => this.flip(-1))
    const addr = element('label', '', '0x')
    this.address.title = 'Hex offset · Enter to jump'
    this.address.onfocus = () => this.pause()
    this.address.onkeydown = (e) => {
      if (e.key === 'Enter' && /^(0x)?[a-f\d]+$/i.test(this.address.value)) {
        this.seek(parseInt(this.address.value, 16))
        this.body.focus()
      }
    }
    addr.append(this.address)
    this.toolbar.append(addr)
    this.next = this.button('right', 'Next Page', () => this.flip(1))
    this.button('last', 'End (Ctrl+End)', () => this.end())
    if (!this.binary) {
      this.followButton.onclick = () => this.follow(!this.doc.follow)
      this.followNote.setAttribute('role', 'status')
      this.toolbar.append(this.followButton, this.followNote)
      this.followState()
      this.resize.observe(this.body)
      document.addEventListener('visibilitychange', this.visibility)
    }
    this.slider.type = 'range'
    this.slider.max = '100000'
    this.slider.title = 'File position'
    this.slider.oninput = () => {
      this.pause()
      const v = Math.floor((Number(this.slider.value) * Math.max(0, this.size - 1)) / 100000)
      clearTimeout(this.timer)
      this.address.value = hex(v, this.digits)
      this.timer = window.setTimeout(() => this.seek(v), 65)
    }
    this.toolbar.append(this.slider)
    if (this.binary) {
      const fmt = element('button', 'format', 'Hex')
      fmt.title = 'Switch search format'
      fmt.onclick = () => {
        this.asHex = !this.asHex
        fmt.textContent = this.asHex ? 'Hex' : 'Text'
        this.resume = 0
        this.query.placeholder = this.asHex ? 'Find bytes' : 'Find text'
      }
      this.toolbar.append(fmt)
    }
    this.query.placeholder = this.asHex ? 'Find bytes' : 'Find text'
    this.query.onfocus = () => this.pause()
    this.query.oninput = () => (this.resume = 0)
    this.query.onkeydown = (e) => {
      if (e.key === 'Enter') this.find()
    }
    this.toolbar.append(this.query)
    this.findNext = this.button('search', 'Find Next', () => this.find())
    const offset = element('i', '', 'OFFSET')
    offset.style.width = this.digits + 'ch'
    this.title.append(
      offset,
      element('b', '', Array.from({ length: 16 }, (_, i) => hex(i, 2)).join(' ')),
      'ASCII',
    )
    this.title.hidden = !this.binary
    this.body.tabIndex = 0
    this.list = new VirtualList(this.body, this.height, (row, index) => this.line(row, index))
    this.body.onscroll = () => {
      this.title.style.transform = 'translateX(-' + this.body.scrollLeft + 'px)'
      // A banner or resize can move the bottom without the user scrolling up.
      const { scrollTop, clientHeight, scrollHeight } = this.body
      if (scrollTop < this.endTop - 1 && scrollTop + clientHeight < scrollHeight - 1) this.pause()
      const first = this.rows[Math.floor(this.body.scrollTop / this.height)]
      if (first && !this.busy && !this.doc.follow) {
        if (!this.binary) this.doc.anchor = first.offset
        this.slider.value = String(Math.floor((first.offset * 100000) / Math.max(1, this.size - 1)))
      }
    }
    this.body.onpointerdown = () => this.pause()
    this.body.onwheel = (e) => this.wheel(e)
    this.body.onkeydown = (e) => this.key(e)
    this.body.oncopy = (e) => {
      const text = this.selectedText()
      if (!text || !e.clipboardData) return
      e.clipboardData.setData('text/plain', text)
      e.preventDefault()
    }
    this.body.oncontextmenu = (e) => {
      e.preventDefault()
      contextMenu(this.editItems(), e.clientX, e.clientY, this.body)
    }
    byId('reader').replaceChildren(this.toolbar, this.title, this.body)
    this.font(font)
    if (doc.follow) void this.followEnd(doc.anchor === undefined ? 'open' : 'resume')
    else void this.seek(this.cursor, false, matchLength)
  }

  suspend() {
    this.seq++
    clearTimeout(this.timer)
    clearTimeout(this.followTimer)
    this.wait(false)
  }
  reconnect() {
    if (this.doc.follow) void this.followEnd('resume')
  }
  private visibility = () => {
    if (!this.doc.follow) return
    if (document.hidden) this.suspend()
    else this.reconnect()
  }
  dispose() {
    this.suspend()
    this.resize.disconnect()
    document.removeEventListener('visibilitychange', this.visibility)
    this.list.dispose()
    byId('reader').replaceChildren()
  }
  focusSearch() {
    this.query.focus()
    this.query.select()
  }
  focus() {
    this.body.focus()
  }
  font(size: number) {
    this.height = size + 8
    this.title.style.fontSize = this.body.style.fontSize = size + 'px'
    this.body.style.lineHeight = this.height + 'px'
    this.list.set(this.rows, this.height)
    this.pinEnd()
  }
  private button(glyph: string, title: string, fn: () => void) {
    const btn = element('button')
    btn.append(icon(glyph))
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.onclick = fn
    this.toolbar.append(btn)
    return btn
  }
  private pick(v: number, match = 0) {
    const previous = this.selected
    const clearMatch = this.match > 0
    this.match = match
    this.selected = rowIndex(this.rows, v)
    this.doc.anchor = this.cursor = v
    this.address.value = hex(v, this.digits)
    this.slider.value = String(Math.floor((v * 100000) / Math.max(1, this.size - 1)))
    byId('position').textContent = 'Offset ' + v.toLocaleString('en-US')
    if (this.match || clearMatch) this.list.refresh()
    else {
      this.list.replace(previous)
      if (previous !== this.selected) this.list.replace(this.selected)
    }
  }
  private wait(v: boolean) {
    this.busy = v
    this.body.setAttribute('aria-busy', String(v))
    this.findNext.disabled = v
  }

  private pinEnd(newPage = false) {
    if ((!newPage && !this.doc.follow) || !this.rows.length) return
    this.list.reveal(this.rows.length - 1)
    this.endTop = this.body.scrollTop
  }
  private followState(note = '') {
    this.followButton.setAttribute('aria-pressed', String(!!this.doc.follow))
    this.followButton.title = this.doc.follow
      ? 'Pause automatic scrolling'
      : 'Jump to the end and follow new text'
    this.followNote.textContent = note || (this.doc.follow === false ? 'Paused' : '')
    this.followNote.title = ''
  }
  private follow(enabled: boolean) {
    // Before the first page arrives there is nothing to freeze. Let that one
    // request finish unless a seek, search or disconnect supersedes it.
    if (!enabled && !this.buffer.length && this.size) clearTimeout(this.followTimer)
    else this.suspend()
    this.endTop = 0
    this.doc.follow = enabled
    this.followState()
    if (enabled) {
      this.resume = 0
      void this.followEnd('resume')
    }
  }
  private pause() {
    if (this.doc.follow) this.follow(false)
  }
  private end() {
    if (this.doc.follow === undefined) void this.seek(this.size - 1)
    else if (!this.doc.follow) this.follow(true)
  }

  private async read(offset: number, length: number, appendLimit?: number) {
    if (!length) return new Uint8Array()
    const data = await rpc<{ bytes: string; offset: string }>('read', {
      path: this.doc.path,
      ...(appendLimit === undefined ? { version: this.doc.version } : { appendLimit }),
      offset,
      length,
    })
    const bytes = Uint8Array.from(atob(data.bytes), (s) => s.charCodeAt(0))
    if (Number(data.offset) !== offset || bytes.length !== length) throw new Error('Incomplete file read.')
    return bytes
  }

  // Only the visible reader requests the current size. Wait for each bounded
  // read before starting the next interval, even with a slow SSH connection.
  private async followEnd(reason: 'open' | 'resume' | 'tick') {
    if (disconnected() || document.hidden || !this.doc.follow) return
    clearTimeout(this.followTimer)
    const n = ++this.seq
    let delay = 750
    try {
      const info =
        reason === 'open'
          ? this.doc
          : await rpc<{ size: string; version: string }>('stat', { path: this.doc.path, kind: 'viewer' })
      if (n !== this.seq) return
      const size = Number(info.size)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size.')
      const shrank = size < this.size
      // Remember an observed truncation even if the replacement read fails
      // and the log grows back to its old size before the next successful stat.
      if (shrank) this.doc.disk = 'changed'
      const reset = this.doc.disk === 'changed'
      if (!reset && size === this.size && reason === 'tick' && this.base + this.buffer.length === size) {
        if (this.followNote.title) this.followState()
        return
      }
      const cached = reset ? new Uint8Array() : this.buffer
      // A truncated log may start over without its original byte order mark.
      const bom = reset ? 0 : this.doc.bom
      const tail = tailWindow(size, bom, this.doc.encoding, this.base, cached)
      const added = await this.read(tail.from, tail.length, size)
      if (n !== this.seq) return
      const bytes = new Uint8Array(size - tail.offset)
      if (tail.keep) bytes.set(tail.keep)
      bytes.set(added, tail.from - tail.offset)
      const rows = decodePage(bytes, tail.offset, tail.start, this.doc.encoding)
      if (shrank) this.followState('File truncated')
      else if (tail.start > this.size) this.followState('Skipped ' + sizeLabel(tail.start - this.size))
      else this.followState()
      this.size = size
      this.doc.bom = bom
      this.doc.size = info.size
      this.doc.version = info.version
      this.digits = Math.max(8, hex(size, 1).length)
      this.rows = rows
      this.start = tail.start
      this.buffer = bytes
      this.base = tail.offset
      this.prev.disabled = this.start <= this.doc.bom
      this.next.disabled = true
      this.list.set(rows, this.height)
      this.pick(Math.max(0, size - 1))
      this.pinEnd(true)
      byId('size').textContent = sizeLabel(size)
      if (this.doc.disk) {
        this.doc.disk = undefined
        this.changed()
      }
    } catch (e) {
      if (n !== this.seq || disconnected()) return
      if (!this.doc.follow) return report(e)
      this.followState('Retrying…')
      this.followNote.title = label(String(e))
      delay = 2000
    } finally {
      if (n === this.seq && this.doc.follow && !disconnected())
        this.followTimer = window.setTimeout(() => this.followEnd('tick'), delay)
    }
  }

  async seek(target: number, bottom = false, match = 0) {
    this.pause()
    clearTimeout(this.timer)
    const n = ++this.seq
    target = Math.max(this.doc.bom, Math.min(this.size - 1, Math.floor(target)))
    const reuse =
      this.rows.length &&
      target >= this.start &&
      target + match <= this.start + page &&
      target < this.start + page
    const aligned = reuse ? this.start : windowStart(target, this.size, this.doc.bom, this.binary)
    const overlap = this.binary ? 0 : /^UTF-/.test(this.doc.encoding) ? 4 : wrap
    const offset = Math.max(this.doc.bom, aligned - overlap)
    this.wait(true)
    try {
      if (aligned !== this.start || !this.rows.length) {
        const length = Math.min(this.size - offset, page + aligned - offset + 4)
        const b = await this.read(offset, length, this.doc.follow === false ? this.size : undefined)
        if (n !== this.seq) return
        this.rows = decodePage(b, offset, aligned, this.doc.encoding)
        this.start = aligned
        this.buffer = b
        this.base = offset
        this.list.set(this.rows, this.height)
      }
      this.prev.disabled = this.start <= this.doc.bom
      this.next.disabled = this.start + page >= this.size
      const row = rowIndex(this.rows, target)
      const above = bottom ? Math.max(0, Math.floor(this.body.clientHeight / this.height) - 3) : 3
      this.body.scrollTop = Math.max(0, (row - above) * this.height)
      this.body.scrollLeft = 0
      this.pick(target, match)
      if (this.selected >= 0) this.list.reveal(this.selected)
      if (match) {
        const mark = this.body.querySelector('mark')
        if (mark) mark.scrollIntoView({ block: 'nearest', inline: 'center' })
      }
    } catch (e) {
      if (n === this.seq) report(e)
    } finally {
      if (n === this.seq) this.wait(false)
    }
  }
  private async find() {
    if (!this.query.value || this.busy) return
    this.pause()
    const n = ++this.seq
    this.wait(true)
    try {
      const r = await rpc<{ match: number; length: number; resume?: number }>('findInFile', {
        path: this.doc.path,
        query: this.query.value,
        hex: this.asHex,
        ...(this.doc.follow === false ? { appendLimit: this.size } : { version: this.doc.version }),
        offset: this.resume,
        encoding: this.doc.encoding,
      })
      if (n !== this.seq) return
      if (r.resume && r.resume < this.size) {
        this.resume = r.resume
        report('Paused at ' + sizeLabel(r.resume) + '. Find again to continue.')
        return
      }
      if (r.resume || r.match < 0 || r.match + r.length > this.size) {
        report('No further matches. Find again from the start.')
        this.resume = 0
        return
      }
      this.resume = r.match + 1
      void this.seek(r.match, false, r.length)
    } catch (e) {
      if (n === this.seq) report(e)
    } finally {
      if (n === this.seq) this.wait(false)
    }
  }
  private flip(direction: number) {
    if (direction > 0 && !this.next.disabled) this.seek(this.start + page)
    if (direction < 0 && !this.prev.disabled) this.seek(this.start - 1, true)
  }
  private wheel(e: WheelEvent) {
    const el = this.body
    if (e.deltaY < 0 && !e.shiftKey) this.pause()
    if (!e.deltaY || e.shiftKey || this.busy || performance.now() - this.last < 260) return
    if (e.deltaY > 0 && el.scrollHeight - el.scrollTop > el.clientHeight + 1) return
    if (e.deltaY < 0 && el.scrollTop > 1) return
    this.last = performance.now()
    this.flip(e.deltaY)
  }
  private key(e: KeyboardEvent) {
    const el = this.body
    if (e.ctrlKey && (e.key === 'Home' || e.key === 'End')) {
      e.preventDefault()
      if (e.key === 'Home') void this.seek(0)
      else this.end()
      return
    }
    if (this.doc.follow && ['ArrowUp', 'PageUp', 'Home'].includes(e.key)) {
      // The browser's animated PageUp can outlive a subsequent Ctrl+End.
      e.preventDefault()
      this.pause()
      if (e.key === 'Home') el.scrollTop = 0
      else if (e.key === 'PageUp' && !el.scrollTop) this.flip(-1)
      else
        el.scrollTop -=
          e.key === 'ArrowUp' ? this.height : Math.max(this.height, el.clientHeight - this.height)
      return
    }
    if (this.binary && e.key.startsWith('Arrow')) {
      const delta: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -16, ArrowDown: 16 }
      const target = Math.min(this.size - 1, Math.max(0, this.cursor + delta[e.key]))
      e.preventDefault()
      if (target < this.start || target >= this.start + page) {
        this.seek(target)
        return
      }
      this.pick(target)
      this.list.reveal(this.selected)
      return
    }
    if (e.key === 'PageUp' && el.scrollTop === 0) {
      e.preventDefault()
      this.flip(-1)
    }
    if (e.key === 'PageDown' && el.scrollHeight - el.scrollTop <= el.clientHeight + 1) {
      e.preventDefault()
      this.flip(1)
    }
  }
  private click(e: MouseEvent, r: Row) {
    if (!window.getSelection()?.isCollapsed) return
    let value = r.offset
    const cell = (e.target as HTMLElement).closest('[data-column]')
    if (cell && r.ascii) {
      const step = Number(cell.getAttribute('data-column'))
      const at = (e.clientX - cell.getBoundingClientRect().left) / cell.getBoundingClientRect().width
      value += Math.min(r.ascii.length - 1, Math.max(0, Math.floor(at * (step === 1 ? 16 : 47 / 3))))
    }
    this.pick(value)
  }
  editItems(): Item[] {
    const text = this.selectedText()
    return [
      [
        'Copy',
        () => {
          this.focus()
          if (text) void copyText(text)
        },
        'Ctrl+C',
        !!text,
      ],
      ['Find', () => this.focusSearch(), 'Ctrl+F'],
    ]
  }
  private selectedText() {
    const s = window.getSelection()
    if (!s || s.isCollapsed || !this.body.contains(s.anchorNode) || !this.body.contains(s.focusNode)) return
    if (this.binary) return s.toString()
    const fragment = s.getRangeAt(0).cloneContents()
    fragment.querySelectorAll('i').forEach((el) => el.remove())
    const lines = fragment.querySelectorAll('.dataRow')
    const value = lines.length
      ? Array.from(
          lines,
          (l, i) => (i && !l.classList.contains('continued') ? '\n' : '') + l.textContent,
        ).join('')
      : fragment.textContent
    return value
  }
  private line(row: Row, index: number) {
    const line = element(
      'div',
      'dataRow ' + (row.more ? 'continued ' : '') + (index === this.selected ? 'picked' : ''),
    )
    const address = element('i', '', (row.more ? '↳ ' : '') + hex(row.offset, this.digits))
    address.style.width = this.digits + 'ch'
    address.title = 'Byte ' + row.offset
    line.append(address)
    const from = Math.max(0, this.cursor - row.offset)
    const to = Math.min(row.bytes, this.cursor + Math.max(1, this.match) - row.offset)
    if (this.binary) {
      const hexCell = element('b'),
        ascii = element('span')
      hexCell.dataset.column = '3'
      ascii.dataset.column = '1'
      marked(hexCell, row.text, from * 3, to * 3 - 1)
      marked(ascii, row.ascii!, from, to)
      line.append(hexCell, ascii)
    } else {
      const text = element('span')
      if (this.match && from < to) {
        const decoder = new TextDecoder(this.doc.encoding, { ignoreBOM: true })
        const start = row.offset - this.base
        const length = (n: number) => decoder.decode(this.buffer.subarray(start, start + n)).length
        marked(text, row.text, length(from), length(to))
      } else text.textContent = row.text
      line.append(text)
    }
    line.onclick = (e) => this.click(e, row)
    return line
  }
}
