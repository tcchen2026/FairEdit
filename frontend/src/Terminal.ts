import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { disconnected, rpc, listen } from './client'
import { action, byId, element, label, report } from './dom'
import { TerminalInput } from './terminalInput'
import { contextMenu, type Item } from './Menu'
import { copyText, pasteText } from './clipboard'
import { maxTerminalTabs, TerminalEvent, TerminalStreams } from './terminalStreams'
import type { Theme } from './theme'

function colors(theme: Theme) {
  return {
    background: theme === 'Black' ? '#000000' : theme === 'Mist' ? '#f4f5f6' : '#15171a',
    foreground: theme === 'Mist' ? '#212632' : '#d7d9df',
    cursor: '#51afff',
  }
}
type Shell = { id: number; shell: string; sequence: number }

// One persistent xterm and input queue per PTY. Hiding its DOM node must
// never close the shell, resize it to zero or redirect output to another tab.
export class TerminalSession {
  private term?: Terminal
  private fit?: FitAddon
  private observer: ResizeObserver
  private id = 0
  private generation = 0
  private offset = 0
  private highWater = 0
  private online = false
  private shell = ''
  private input = new TerminalInput((text) => rpc('termInput', { text, terminal: this.id }), report)
  status = 'Starting…'

  constructor(
    readonly node: HTMLElement,
    public title: string,
    private theme: Theme,
    private font: number,
    private streams: TerminalStreams,
    private changed: () => void,
    private ended: () => void,
  ) {
    node.tabIndex = -1
    node.addEventListener('contextmenu', this.menu, true)
    node.setAttribute('role', 'region')
    node.setAttribute('aria-label', title)
    this.observer = new ResizeObserver(() => this.layout())
    this.observer.observe(node)
  }

  private layout() {
    if (this.node.clientWidth && this.node.clientHeight) this.fit?.fit()
  }

  focus() {
    this.layout()
    if (this.term) this.term.focus()
    else this.node.focus({ preventScroll: true })
  }

  private menu = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!this.term || (!e.shiftKey && this.term.modes.mouseTrackingMode !== 'none')) return
    contextMenu(this.editItems(), e.clientX, e.clientY, this.term.textarea ?? this.node)
  }

  editItems(): Item[] {
    const term = this.term
    const generation = this.generation
    const selected = term?.getSelection() ?? ''
    const visible = () => this.term === term && !!this.node.clientHeight
    const writable = () => visible() && generation === this.generation && this.online && !disconnected()
    return [
      [
        'Copy',
        () => {
          if (!visible()) return
          this.focus()
          void copyText(selected)
        },
        '',
        !!selected,
      ],
      [
        'Paste',
        () => {
          if (!term || !writable()) return
          this.focus()
          void pasteText((text) => {
            if (writable() && this.node.contains(document.activeElement)) term.paste(text)
          }, 'Ctrl+Shift+V')
        },
        '',
        writable(),
      ],
    ]
  }

  close(send: boolean) {
    this.node.removeEventListener('contextmenu', this.menu, true)
    this.generation++
    this.streams.release(this.id, this.receive, send)
    if (send && this.id) void rpc('termClose', { terminal: this.id }).catch(report)
    this.id = 0
    this.input.reset()
    this.online = false
    this.observer.disconnect()
    this.term?.dispose()
    this.term = undefined
    this.node.replaceChildren()
    this.ended()
  }

  fontSize(size: number) {
    if (this.font === size) return
    this.font = size
    if (this.term) {
      this.term.options.fontSize = size
      this.layout()
    }
  }

  color(theme: Theme) {
    this.theme = theme
    if (this.term) this.term.options.theme = colors(theme)
  }

  suspend() {
    if (!this.id || !this.term) return this.close(false)
    this.generation++
    this.streams.release(this.id, this.receive)
    this.input.reset()
    this.online = false
    this.term.options.disableStdin = true
    this.status = 'Disconnected'
    this.changed()
  }

  async resume() {
    if (!this.term || !this.id) return
    const gen = ++this.generation
    this.status = 'Restoring…'
    this.changed()
    this.streams.begin(this.receive)
    try {
      const result = await rpc<Shell>('termResume', { terminal: this.id, sequence: this.offset })
      if (gen !== this.generation) return
      if (result.id !== this.id || result.sequence < this.offset)
        throw new Error('Invalid terminal position.')
      this.attach(result)
    } catch (e) {
      if (gen !== this.generation || disconnected()) return
      report(e)
      this.close(false)
    }
  }

  async start() {
    const gen = ++this.generation
    try {
      const { Terminal, FitAddon } = await import('./xterm')
      if (this.generation !== gen) return
      const xterm = (this.term = new Terminal({
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: this.font,
        lineHeight: 1.15,
        cursorBlink: true,
        rightClickSelectsWord: false,
        scrollback: 3000,
        theme: colors(this.theme),
        allowProposedApi: false,
        disableStdin: true,
        linkHandler: { activate: () => {}, allowNonHttpProtocols: false },
      }))
      // Terminal output has no authority to create links or access the clipboard.
      for (const osc of [8, 52]) xterm.parser.registerOscHandler(osc, () => true)
      xterm.loadAddon((this.fit = new FitAddon()))
      // Importing xterm is asynchronous. Only the surface the user still
      // has focused should take keyboard input when the module finishes.
      const focused = document.activeElement === this.node
      xterm.open(this.node)
      this.layout()
      if (focused && this.node.clientHeight) xterm.focus()
      xterm.onData((text) => {
        if (this.online) this.input.push(text)
      })
      xterm.onResize(({ cols, rows }) => {
        if (this.online) void rpc('termResize', { cols, rows, terminal: this.id }).catch(() => {})
      })
      this.streams.begin(this.receive)
      const result = await rpc<Shell>('termStart', { cols: xterm.cols, rows: xterm.rows })
      if (this.generation !== gen) {
        void rpc('termClose', { terminal: result.id }).catch(() => {})
        return
      }
      this.attach(result)
    } catch (e) {
      if (this.generation === gen) {
        report(e)
        this.close(false)
      }
    }
  }

  private attach(result: Shell) {
    this.id = result.id
    this.shell = label(result.shell.split(/[\\/]/).pop() || 'Shell')
    this.highWater = result.sequence
    this.ready(this.offset)
    this.streams.attach(this.id, this.receive)
  }

  private ready(written: number) {
    if (!this.term || this.online || written < this.highWater) return
    this.layout()
    this.online = true
    this.term.options.disableStdin = false
    this.status = this.shell
    this.changed()
    void rpc('termResize', { cols: this.term.cols, rows: this.term.rows, terminal: this.id }).catch(() => {})
  }

  private receive = (msg: TerminalEvent) => {
    if (!this.term || this.id !== msg.id) return
    if (!('chunk' in msg)) return this.close(false)
    const bytes = Uint8Array.from(atob(msg.chunk), (c) => c.charCodeAt(0))
    if (msg.sequence <= this.offset || (!msg.truncated && msg.sequence !== this.offset + bytes.length)) {
      report('Invalid terminal stream position.')
      this.close(true)
      return
    }
    if (msg.truncated) {
      this.term.write('\x18\x1b[0m\r\n[Earlier output exceeded the 2 MiB replay buffer.]\r\n')
    }
    // Keep this xterm instance on reconnect. Already queued bytes will still
    // render. A late callback must never grant credit to the next transport.
    this.offset = msg.sequence
    const epoch = this.generation
    this.term.write(bytes, () => {
      if (epoch !== this.generation) return
      this.ready(msg.sequence)
      void rpc('termAck', { terminal: this.id }).catch(() => {})
    })
  }
}

export class Terminals {
  private streams = new TerminalStreams()
  private panel = byId('terminal-panel')
  private bottom?: TerminalSession
  private sessions = new Set<TerminalSession>()
  private serial = 0
  private font = 14

  constructor(
    private theme: Theme,
    private changed: () => void,
    private removeTab: (tab: TerminalSession) => void,
  ) {
    action('hide-term', () => this.hide())
    action('end-term', () => this.bottom?.close(true))
    listen<TerminalEvent>('terminal', (event) => this.streams.deliver(event))
    listen<{ id: number }>('termExit', ({ id }) => this.streams.deliver({ id }))
  }

  get visible() {
    return !this.panel.hidden
  }
  focusedEdits() {
    if (this.visible && this.bottom?.node.contains(document.activeElement)) return this.bottom.editItems()
  }
  get count() {
    return this.sessions.size
  }
  get tabCount() {
    return this.count - Number(!!this.bottom)
  }

  private create(tab: boolean) {
    const node = tab ? element('div', 'terminal-host terminal-page') : byId('pty')
    const title = tab ? 'Terminal ' + ++this.serial : 'Terminal'
    const session = new TerminalSession(
      node,
      title,
      this.theme,
      this.font,
      this.streams,
      () => {
        if (tab) this.changed()
        else {
          byId('shell').textContent = session.status
          byId<HTMLButtonElement>('end-term').disabled = disconnected()
        }
      },
      () => {
        if (!this.sessions.delete(session)) return
        if (tab) {
          node.remove()
          this.removeTab(session)
        } else {
          this.bottom = undefined
          this.hide()
        }
      },
    )
    this.sessions.add(session)
    if (tab) byId('terminal-tabs').append(node)
    else {
      byId('shell').textContent = session.status
      byId<HTMLButtonElement>('end-term').disabled = false
    }
    void session.start()
    return session
  }

  newTab() {
    if (disconnected()) return report('Reconnect to open a terminal.')
    if (this.tabCount >= maxTerminalTabs)
      return report('Close a terminal tab to open another. The bottom panel is available separately.')
    return this.create(true)
  }

  show() {
    if (disconnected() && !this.bottom) return report('Reconnect to open a terminal.')
    this.panel.hidden = false
    byId('toggle-panel').setAttribute('aria-pressed', 'true')
    this.bottom ??= this.create(false)
    this.bottom.focus()
  }

  hide() {
    this.panel.hidden = true
    byId('toggle-panel').setAttribute('aria-pressed', 'false')
  }

  fontSize(size: number) {
    this.font = size
    for (const session of this.sessions) session.fontSize(size)
  }
  color(theme: Theme) {
    this.theme = theme
    for (const session of this.sessions) session.color(theme)
  }
  suspend() {
    for (const session of this.sessions) session.suspend()
  }
  resume() {
    for (const session of this.sessions) void session.resume()
  }
  reset() {
    for (const session of this.sessions) session.close(false)
    this.streams = new TerminalStreams()
    this.serial = 0
  }
}
