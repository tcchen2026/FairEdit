import type { IBuffer, Terminal } from '@xterm/xterm'

export type TerminalPath = { path: string; line?: number; column?: number }
export type PathNavigation = {
  root: () => string | undefined
  known: (name: string) => boolean
  open: (target: TerminalPath) => void
}

// Take whole tokens. Never salvage a relative suffix from a URL, an outside
// absolute path or a parent traversal. The server still checks every open.
const token =
  /(?:^|[\s(\[<{,;|])("[^"]+"|'[^']+'|\x60[^\x60]+\x60|[^\s"'|\x60<>()\[\]{},;]+)(:\d+(?::\d+)?|\(\d+,\d+\)|, line \d+)?/gu
const position = /:(\d+)(?::(\d+))?(?=:|$)|(?:\((\d+),(\d+)\)|, line (\d+)|#L(\d+)(?:C(\d+))?)$/
const unsafe = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/

export function terminalPathAt(text: string, index: number, root: string, known: (name: string) => boolean) {
  if (text.length > 8192 || !root || unsafe.test(text)) return
  const windows = /^[a-z]:[\\/]/i.test(root) || root.startsWith('\\\\')
  for (const match of text.matchAll(token)) {
    const raw = match[1] + (match[2] ?? '')
    const start = match.index! + match[0].length - raw.length
    if (start > index) return
    if (index >= start + raw.length) continue
    if (/(?:^|[\\/])\.\.[:.]?$/.test(raw)) return
    const quoted = /^["'\x60]/.test(raw)
    const candidate = quoted ? match[1].slice(1, -1) + (match[2] ?? '') : raw.replace(/[.:]+$/, '')
    const where = candidate.match(position)
    // grep and compilers may put the message directly after a location.
    const end = start + (quoted ? raw.length : where ? where.index! + where[0].length : candidate.length)
    if (index >= end) return
    let path = where ? candidate.slice(0, where.index) : candidate
    if (windows) {
      root = root.replaceAll('\\', '/')
      path = path.replaceAll('\\', '/')
    }
    const prefix = root.replace(/\/$/, '') + '/'
    const absolute = path.startsWith('/') || /^[a-z]:\//i.test(path)
    if (absolute) {
      const base = path.slice(0, prefix.length)
      if (windows ? base.toLowerCase() !== prefix.toLowerCase() : base !== prefix) return
      path = path.slice(prefix.length)
    }
    const explicit = absolute || path.includes('/')
    path = path.replace(/^(\.\/)+/, '').replace(/\/$/, '')
    if (!path || path.length > 4096 || /^[-~$]/.test(path) || /[\\:*?"<>|]/.test(path)) return
    const parts = path.split('/')
    if (parts.some((p) => !p || p === '.' || p === '..' || /^\.git$/i.test(p))) return
    if (windows && parts.some((p) => /[ .]$/.test(p))) return
    if (
      !explicit &&
      !known(path) &&
      !/^(?:.*\.[\p{L}_][\p{L}\p{N}_-]*|Makefile|Dockerfile|README|LICENSE)$/u.test(path)
    )
      return
    const line = where && Number(where[1] ?? where[3] ?? where[5] ?? where[6])
    const column = where && Number(where[2] ?? where[4] ?? where[7] ?? 1)
    const positive = (v: number | null) => v && Number.isSafeInteger(v) && v > 0 && v <= 0x7fffffff
    if (where && (!positive(line) || !positive(column))) return
    return { start, end, path, line: line ?? undefined, column: column ?? undefined }
  }
}

// xterm stores display columns, not string offsets. Join only soft wraps
// and map the matched text back to cells, including both halves of wide glyphs.
export function pathAtCell(buffer: IBuffer, cols: number, row: number, x: number, nav: PathNavigation) {
  const root = nav.root()
  if (!root || cols < 1) return
  let first = row
  while (buffer.getLine(first)?.isWrapped) {
    if (--first < 0 || (row - first) * cols > 8192) return
  }
  const cells: number[] = []
  const cell = buffer.getNullCell()
  let text = ''
  let index = -1
  for (let y = first; ; y++) {
    const line = buffer.getLine(y)
    if (!line || (y - first) * cols >= 8192) return
    const wraps = buffer.getLine(y + 1)?.isWrapped
    for (let i = 0; i < cols; i++) {
      if (!line.getCell(i, cell) || !cell.getWidth()) continue
      if (cell.isInvisible()) return
      const chars = cell.getChars()
      if (
        !chars &&
        wraps &&
        i === cols - 1 &&
        buffer
          .getLine(y + 1)
          ?.getCell(0)
          ?.getWidth() === 2
      )
        continue
      if (y === row && i <= x && x < i + cell.getWidth()) index = text.length
      if (text.length + chars.length > 8192) return
      for (let j = 0; j < (chars.length || 1); j++) cells.push(y * cols + i)
      text += chars || ' '
    }
    if (!wraps) {
      cells.push((y + 1) * cols)
      break
    }
  }
  const hit = terminalPathAt(text, index, root, nav.known)
  if (hit) return { ...hit, start: cells[hit.start], end: cells[hit.end] }
}

type Hit = ReturnType<typeof pathAtCell>

// Only the pointed line is examined, and only while the modifier is held.
// Do not ask the host about arbitrary output on mouse movement.
export class TerminalPaths {
  private screen: HTMLElement
  private marker = document.createElement('div')
  private pointer?: MouseEvent
  private pressed: Hit
  private active = false
  private events = new AbortController()

  private term: Terminal
  private nav: PathNavigation
  private mac: boolean
  constructor(term: Terminal, nav: PathNavigation, mac: boolean) {
    this.term = term
    this.nav = nav
    this.mac = mac
    this.screen = term.element!.querySelector('.xterm-screen')!
    this.marker.className = 'terminal-path'
    this.screen.append(this.marker)
    const options = { capture: true, signal: this.events.signal }
    window.addEventListener('keydown', this.key, options)
    window.addEventListener('keyup', this.key, options)
    window.addEventListener('blur', this.clear, options)
    this.screen.addEventListener('mouseleave', this.clear, options)
    this.screen.addEventListener('mouseup', this.release, options)
    term.onRender(() => {
      if (this.active) this.draw()
    })
  }

  dispose() {
    this.clear()
    this.events.abort()
    this.marker.remove()
  }

  clear = () => {
    this.pointer = this.pressed = undefined
    this.active = false
    this.draw()
  }
  private modified(e: KeyboardEvent | MouseEvent) {
    return (this.mac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey
  }
  private key = (e: KeyboardEvent) => {
    if (!this.pointer || this.active === this.modified(e)) return
    this.active = this.modified(e)
    if (!this.active) this.pressed = undefined
    this.draw()
  }
  move(e: MouseEvent) {
    this.pointer = e
    if (!this.active && !this.modified(e)) return
    this.active = this.modified(e)
    if (this.draw() || this.pressed) e.stopPropagation()
  }
  press(e: MouseEvent) {
    this.pressed = undefined
    if (e.button !== 0 || !this.modified(e)) return false
    this.pointer = e
    this.active = true
    this.pressed = this.draw()
    return !!this.pressed
  }
  private release = (e: MouseEvent) => {
    const down = this.pressed
    this.pressed = undefined
    if (!down || e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    if (!this.modified(e)) return
    this.pointer = e
    const hit = this.draw()
    if (
      hit &&
      down.start === hit.start &&
      down.end === hit.end &&
      down.path === hit.path &&
      down.line === hit.line &&
      down.column === hit.column
    )
      this.nav.open(hit)
  }
  private draw(): Hit {
    this.marker.replaceChildren()
    this.screen.classList.remove('has-path')
    if (!this.pointer || !this.active) return
    const { left, top, width, height } = this.screen.getBoundingClientRect()
    const { cols, rows, buffer } = this.term
    const x = Math.floor(((this.pointer.clientX - left) * cols) / width)
    const y = Math.floor(((this.pointer.clientY - top) * rows) / height)
    if (!width || !height || x < 0 || x >= cols || y < 0 || y >= rows) return
    const first = buffer.active.viewportY
    const hit = pathAtCell(buffer.active, cols, y + first, x, this.nav)
    if (!hit) return
    this.screen.classList.add('has-path')
    this.marker.title = hit.path
    for (let i = Math.max(first, Math.floor(hit.start / cols)); i < first + rows && i * cols < hit.end; i++) {
      const from = Math.max(0, hit.start - i * cols)
      const to = Math.min(cols, hit.end - i * cols)
      const mark = document.createElement('i')
      mark.style.left = (from * 100) / cols + '%'
      mark.style.width = ((to - from) * 100) / cols + '%'
      mark.style.top = ((i - first + 1) * 100) / rows + '%'
      this.marker.append(mark)
    }
    return hit
  }
}
