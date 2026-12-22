import { rpc, sizeLabel } from './client'
import type { Doc } from './editor'
import { decodePage, Row, page, hex, wrap, rowIndex, windowStart } from './rows'
import { VirtualList } from './VirtualList'
import { contextMenu, type Item } from './Menu'
import { copyText } from './clipboard'
import { icon } from './icons'
import { byId, element, report } from './dom'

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
    this.address.onkeydown = (e) => {
      if (e.key === 'Enter' && /^(0x)?[a-f\d]+$/i.test(this.address.value)) {
        this.seek(parseInt(this.address.value, 16))
        this.body.focus()
      }
    }
    addr.append(this.address)
    this.toolbar.append(addr)
    this.next = this.button('right', 'Next Page', () => this.flip(1))
    this.button('last', 'End (Ctrl+End)', () => this.seek(this.size - 1))
    this.slider.type = 'range'
    this.slider.max = '100000'
    this.slider.title = 'File position'
    this.slider.oninput = () => {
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
      const first = this.rows[Math.floor(this.body.scrollTop / this.height)]
      if (first && !this.busy) {
        if (!this.binary) this.doc.anchor = first.offset
        this.slider.value = String(Math.floor((first.offset * 100000) / Math.max(1, this.size - 1)))
      }
    }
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
    this.seek(this.cursor, false, matchLength)
  }
  dispose() {
    this.seq++
    clearTimeout(this.timer)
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
  async seek(target: number, bottom = false, match = 0) {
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
        const data = await rpc<{ bytes: string }>('read', {
          path: this.doc.path,
          version: this.doc.version,
          offset,
          length: page + aligned - offset + 4,
        })
        if (n !== this.seq) return
        const b = Uint8Array.from(atob(data.bytes), (s) => s.charCodeAt(0))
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
    const n = ++this.seq
    this.wait(true)
    try {
      const r = await rpc<{ match: number; length: number; resume?: number }>('findInFile', {
        path: this.doc.path,
        query: this.query.value,
        hex: this.asHex,
        version: this.doc.version,
        offset: this.resume,
        encoding: this.doc.encoding,
      })
      if (n !== this.seq) return
      if (r.resume) {
        this.resume = r.resume
        report('Paused at ' + sizeLabel(r.resume) + '. Find again to continue.')
        return
      }
      if (r.match < 0) {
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
      this.seek(e.key === 'Home' ? 0 : this.size - 1)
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
