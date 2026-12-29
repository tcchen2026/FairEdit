import { ipad, terminalKey, type PadKey } from './ipad'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { disconnected, rpc, listen, type TerminalView } from './client'
import { action, byId, element, label, report } from './dom'
import { TerminalInput } from './terminalInput'
import { TerminalPaths, type PathNavigation } from './terminalPaths'
import { contextMenu, type Item } from './Menu'
import { copyText, pasteText } from './clipboard'
import { offeredText } from './terminalClipboard'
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

const mac = ipad || navigator.platform.startsWith('Mac')
const windows = navigator.platform.startsWith('Win')
const [copyKey, pasteKey] = mac
  ? ['Cmd+C', 'Cmd+V']
  : windows
    ? ['Ctrl+C', 'Ctrl+V']
    : ['Ctrl+Shift+C', 'Ctrl+Shift+V']

// One persistent xterm and input queue per PTY. Hiding its DOM node must
// never close the shell, resize it to zero or redirect output to another tab.
export class TerminalSession {
  private term?: Terminal
  private paths?: TerminalPaths
  private fit?: FitAddon
  private observer: ResizeObserver
  private id = 0
  private generation = 0
  private offset = 0
  private highWater = 0
  private online = false
  private shell = ''
  private copying = false
  // Text a program asked to copy. It waits like a selection. Only the user can
  // move it to the clipboard.
  private offered = ''
  private input = new TerminalInput((text) => rpc('termInput', { text, terminal: this.id }), report)
  status = 'Starting…'

  constructor(
    readonly node: HTMLElement,
    public title: string,
    private theme: Theme,
    private font: number,
    private streams: TerminalStreams,
    private navigation: PathNavigation,
    private changed: () => void,
    private ended: () => void,
  ) {
    node.tabIndex = -1
    if (ipad) node.addEventListener('click', this.tap)
    node.addEventListener('mousedown', this.press, true)
    node.addEventListener('mousemove', this.hover, true)
    node.addEventListener('contextmenu', this.menu, true)
    node.addEventListener('copy', this.copy)
    node.setAttribute('role', 'region')
    node.setAttribute('aria-label', title)
    this.observer = new ResizeObserver(() => this.layout())
    this.observer.observe(node)
  }

  private tap = (event: MouseEvent) => {
    if (
      !event.defaultPrevented &&
      !event.metaKey &&
      !event.ctrlKey &&
      this.online &&
      !this.term?.hasSelection()
    )
      this.term?.focus()
  }

  sendKey(key: PadKey, control = '') {
    const term = this.term
    if (!term || document.activeElement !== term.textarea) return false
    if (this.online && !disconnected() && this.node.clientHeight) {
      const text = control || terminalKey(key, term.modes.applicationCursorKeysMode)
      if (text) term.input(text, true)
    }
    return true
  }

  // A software keyboard can emit beforeinput without the corresponding
  // hardware Enter/Backspace. xterm cancels keys it already handled.
  private softwareInput(term: Terminal) {
    const input = term.textarea
    if (!input) return
    let composing = false
    input.addEventListener('compositionstart', () => (composing = true))
    input.addEventListener('compositionend', () => (composing = false))
    input.addEventListener('beforeinput', (event) => {
      if (
        !event.cancelable ||
        event.defaultPrevented ||
        event.isComposing ||
        composing ||
        !this.online ||
        this.term !== term ||
        input !== document.activeElement
      )
        return
      const text =
        event.inputType === 'deleteContentBackward'
          ? '\x7f'
          : event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph'
            ? '\r'
            : event.inputType === 'insertText'
              ? event.data
              : ''
      if (!text) return
      event.preventDefault()
      term.input(text, true)
    })
  }

  private layout() {
    if (this.node.clientWidth && this.node.clientHeight) this.fit?.fit()
  }
  get terminalId() {
    return this.id
  }

  focus() {
    this.layout()
    if (this.term) this.term.focus()
    else this.node.focus({ preventScroll: true })
  }

  // The right button always opens our menu. Hide the press from a program that
  // tracks the mouse, or one click would act in both places.
  private press = (e: MouseEvent) => {
    if (!this.term) return
    // Option forces a selection while a program has the mouse. A short click
    // must not reach that program as arrow keys.
    this.term.options.altClickMovesCursor = this.term.modes.mouseTrackingMode === 'none'
    if (e.button !== 2 && !(mac && e.button === 0 && e.ctrlKey)) {
      this.offered = ''
      if (!this.online || !this.paths?.press(e)) return
    }
    e.preventDefault()
    e.stopPropagation()
  }

  // xterm counts a motion report as input and clears the selection. Hold the
  // reports back while the user has something to copy.
  private hover = (e: MouseEvent) => {
    if (this.online) this.paths?.move(e)
    if (!e.buttons && this.term?.hasSelection()) e.stopPropagation()
  }

  private menu = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (this.term) contextMenu(this.editItems(), e.clientX, e.clientY, this.term.textarea ?? this.node)
  }

  // Cmd+C raises this event even with nothing selected. xterm has already
  // answered it when the terminal has its own selection.
  private copy = (e: ClipboardEvent) => {
    if (e.defaultPrevented || !this.offered) return
    e.clipboardData?.setData('text/plain', this.offered)
    e.preventDefault()
  }

  // Return false to keep a key from xterm. The browser then raises a paste
  // event without a permission prompt, and xterm still brackets the text.
  // Cmd+C and Cmd+V already work this way. Compare the key codes xterm uses.
  private shortcut = (e: KeyboardEvent) => {
    const term = this.term
    if (!term || mac || e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true
    if (!windows && !e.shiftKey) return true
    if (e.keyCode === 86) return false
    if (e.keyCode !== 67) return true
    if (!e.repeat) {
      const selected = term.getSelection()
      // Plain Ctrl+C is also the interrupt key. It takes offered text only from
      // a program that owns the mouse, and still reaches that program.
      const offered = e.shiftKey || term.modes.mouseTrackingMode !== 'none' ? this.offered : ''
      this.copying = !!(selected || offered)
      void copyText(selected || offered)
      if (!selected) return true
      term.clearSelection()
    } else if (!this.copying) return true
    // Holding the key must not copy first and then interrupt.
    e.preventDefault()
    return false
  }

  editItems(): Item[] {
    const term = this.term
    const generation = this.generation
    const selected = term?.getSelection() || this.offered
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
        copyKey,
        !!selected,
      ],
      [
        'Paste',
        () => {
          if (!term || !writable()) return
          this.focus()
          void pasteText((text) => {
            if (writable() && this.node.contains(document.activeElement)) term.paste(text)
          }, pasteKey)
        },
        pasteKey,
        writable(),
      ],
    ]
  }

  close(send: boolean) {
    this.node.removeEventListener('mousedown', this.press, true)
    this.node.removeEventListener('mousemove', this.hover, true)
    this.node.removeEventListener('contextmenu', this.menu, true)
    if (ipad) this.node.removeEventListener('click', this.tap)
    this.node.removeEventListener('copy', this.copy)
    this.generation++
    this.streams.release(this.id, this.receive, send)
    if (send && this.id) void rpc('termClose', { terminal: this.id }).catch(report)
    this.id = 0
    this.input.reset()
    this.online = false
    this.observer.disconnect()
    this.paths?.dispose()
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
    this.paths?.clear()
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

  async start(existing?: number) {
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
        macOptionClickForcesSelection: true,
        scrollback: 3000,
        theme: colors(this.theme),
        allowProposedApi: false,
        disableStdin: true,
        linkHandler: { activate: () => {}, allowNonHttpProtocols: false },
      }))
      // Terminal output has no authority to create links or access the clipboard.
      // A terminal on screen can only offer text for the user to copy.
      xterm.parser.registerOscHandler(8, () => true)
      xterm.parser.registerOscHandler(52, (data) => {
        if (this.node.clientHeight) this.offered = offeredText(data, report) ?? this.offered
        return true
      })
      xterm.onKey(() => (this.offered = ''))
      xterm.attachCustomKeyEventHandler(this.shortcut)
      xterm.loadAddon((this.fit = new FitAddon()))
      // Importing xterm is asynchronous. Only the surface the user still
      // has focused should take keyboard input when the module finishes.
      const focused = document.activeElement === this.node
      xterm.open(this.node)
      if (ipad) this.softwareInput(xterm)
      this.paths = new TerminalPaths(xterm, this.navigation, mac)
      this.layout()
      if (focused && this.node.clientHeight) xterm.focus()
      xterm.onData((text) => {
        if (this.online) this.input.push(text)
      })
      xterm.onResize(({ cols, rows }) => {
        if (this.online) void rpc('termResize', { cols, rows, terminal: this.id }).catch(() => {})
      })
      this.streams.begin(this.receive)
      const result = existing
        ? await rpc<Shell>('termResume', { terminal: existing, sequence: 0 })
        : await rpc<Shell>('termStart', {
            cols: xterm.cols,
            rows: xterm.rows,
            kind: this.node.id === 'pty' ? 'panel' : 'tab',
          })
      if (this.generation !== gen) {
        if (!existing) void rpc('termClose', { terminal: result.id }).catch(() => {})
        return
      }
      if (existing && result.id !== existing) throw new Error('Unexpected terminal ID.')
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
    private navigation: PathNavigation,
  ) {
    action('hide-term', () => this.hide())
    action('end-term', () => this.bottom?.close(true))
    listen<TerminalEvent>('terminal', (event) => this.streams.deliver(event))
    listen<{ id: number }>('termExit', ({ id }) => this.streams.deliver({ id }))
  }

  get visible() {
    return !this.panel.hidden
  }
  sendKey(key: PadKey, control = '') {
    for (const session of this.sessions) if (session.sendKey(key, control)) return true
    return false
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

  private create(tab: boolean, existing?: number) {
    const node = tab ? element('div', 'terminal-host terminal-page') : byId('pty')
    const title = tab ? 'Terminal ' + ++this.serial : 'Terminal'
    const session = new TerminalSession(
      node,
      title,
      this.theme,
      this.font,
      this.streams,
      this.navigation,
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
    void session.start(existing)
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
  resume(views?: TerminalView[]) {
    // Another device can have opened or closed terminals since our last
    // attachment. Reuse local renderers and replay only missing streams.
    const missing = new Map(views?.map((view) => [view.id, view]))
    for (const session of this.sessions) {
      if (!views || missing.delete(session.terminalId)) void session.resume()
      else session.close(false)
    }
    const tabs: TerminalSession[] = []
    for (const { id, panel } of missing.values()) {
      if (panel) {
        this.panel.hidden = false
        byId('toggle-panel').setAttribute('aria-pressed', 'true')
        this.bottom = this.create(false, id)
      } else tabs.push(this.create(true, id))
    }
    return tabs
  }
  reset() {
    for (const session of this.sessions) session.close(false)
    this.streams = new TerminalStreams()
    this.serial = 0
  }
}
