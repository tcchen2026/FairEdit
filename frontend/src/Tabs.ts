import { ipad, shortcutLabel, type PadKey } from './ipad'
import { disconnected, FileInfo, Location, nameOf, rpc, sizeLabel, type TerminalView } from './client'
import type { Doc, Editor } from './editor'
import type { Theme } from './theme'
import { byId, element, label, promptUser, report } from './dom'
import { fileIcon, icon, mark } from './icons'
import { Reader } from './Reader'
import { logName } from './rows'
import { DiffView, type Review } from './DiffView'
import { pasteText } from './clipboard'
import { TerminalSession, Terminals } from './Terminal'
import type { PathNavigation } from './terminalPaths'
import { contextMenu, type Item } from './Menu'
import { Preview, previewable } from './Preview'
import { win } from './window'

type Page = Doc | TerminalSession | DiffView
type Destination = string | TerminalSession | DiffView
function isDoc(page: Page): page is Doc {
  return !(page instanceof TerminalSession) && !(page instanceof DiffView)
}
const browsingTabs = 3
const maxDocuments = 32
const tabStates = {
  R: 'Viewed, available for replacement',
  K: 'Kept open',
  dirty: 'Unsaved changes',
  W: 'Saved, kept open',
}

function fileLabel(path: string) {
  const name = label(nameOf(path))
  const end = name.lastIndexOf('.')
  const title = element('span', 'tab-label')
  if (end > 0 && name.length - end <= 10) {
    title.append(element('span', '', name.slice(0, end)), element('span', '', name.slice(end)))
  } else title.append(element('span', '', name))
  return title
}

export class Tabs {
  private host?: string
  // Use object identity for terminals. A file name can never identify a PTY.
  private pages: Page[] = []
  private active?: Page
  private lastTerminal?: TerminalSession
  readonly terminals: Terminals
  readonly diff: DiffView
  private editor?: Editor
  private engine?: typeof import('./editor')
  private reader?: Reader
  private preview?: Preview
  private history: Destination[] = []
  private at = -1
  private serial = 0
  private use = 0
  private font = 14
  private defaultFont = 14
  private tabSize?: number
  private defaultWrap: Doc['wordWrap']
  private workspace = ''
  private pendingChecks = new Set<Doc>()
  private checking = new Set<Doc>()
  private get docs() {
    return this.pages.filter(isDoc)
  }
  get current() {
    return this.active && isDoc(this.active) ? this.active : undefined
  }
  get reviewing() {
    return this.active === this.diff
  }
  get terminal() {
    return this.active instanceof TerminalSession ? this.active : undefined
  }

  constructor(
    private theme: Theme,
    private changed: (d?: Doc) => void,
    private saved: () => void,
    refreshGit: () => void,
    navigation: Omit<PathNavigation, 'open'> & { reveal: (path: string) => void },
  ) {
    this.diff = new DiffView((path) => void this.open(path), refreshGit)
    this.terminals = new Terminals(
      theme,
      () => this.draw(),
      (tab) => this.remove([tab]),
      {
        ...navigation,
        open: async ({ path, line, column }) => {
          if (!this.docs.some((d) => d.path === path)) {
            const id = ++this.serial
            byId('busy').textContent = 'Checking ' + label(path)
            try {
              const entry = await rpc<{ dir: boolean }>('inspectEntry', { path })
              if (id !== this.serial || disconnected()) return
              if (entry.dir) return navigation.reveal(path)
            } catch (e) {
              if (id === this.serial) report(e)
              return
            } finally {
              if (id === this.serial) byId('busy').textContent = ''
            }
          }
          await this.open(path, { line, column })
        },
      },
    )
    const button = byId<HTMLButtonElement>('rail-term')
    button.onclick = (e) => {
      if (e.shiftKey || !this.lastTerminal) this.newTerminal()
      else this.select(this.lastTerminal)
    }
    button.oncontextmenu = (e) => {
      e.preventDefault()
      if (!button.disabled) contextMenu(this.terminalItems(), e.clientX, e.clientY, button)
    }
    byId('new-terminal').onclick = () => this.newTerminal()
    const tabs = byId('tabs')
    tabs.onwheel = (e) => {
      tabs.scrollLeft += e.deltaY
    }
    this.draw()
  }
  setHost(host: string) {
    this.host = host
    this.draw()
  }
  color(theme: Theme) {
    this.theme = theme
    this.engine?.setTheme(theme)
  }
  private position(pos: { lineNumber: number; column: number }) {
    if (this.current?.model) byId('position').textContent = 'Ln ' + pos.lineNumber + ', Col ' + pos.column
  }
  reset(workspace: string) {
    this.suspend()
    this.workspace = workspace
    this.serial++
    this.editor?.setModel(null)
    this.diff.reset()
    for (const d of this.docs) d.model?.dispose()
    this.pages = []
    this.lastTerminal = undefined
    this.terminals.reset()
    this.history = []
    this.at = -1
    byId('busy').textContent = ''
    this.show()
  }
  under(path: string) {
    return this.docs.filter((d) => d.path === path || d.path.startsWith(path + '/'))
  }

  moved(from: string, to: string, previous: string, version: string) {
    this.serial++
    byId('busy').textContent = ''
    const renamed = (path: string) =>
      path === from || path.startsWith(from + '/') ? to + path.slice(from.length) : path
    for (const doc of this.docs) {
      const target = renamed(doc.path)
      if (target !== doc.path) {
        if (doc.path === from && doc.version.split(':')[0] === previous)
          doc.version = version + doc.version.slice(previous.length)
        doc.path = target
        if (doc.model) this.engine?.retitle(doc.model, target)
      }
    }
    this.history = this.history.map((item) => (typeof item === 'string' ? renamed(item) : item))
    if (this.current) this.show(this.current, undefined, false)
    else this.draw()
    void this.checkDisk()
  }

  deleted(path: string) {
    this.serial++
    byId('busy').textContent = ''
    const closing = this.under(path)
    for (const doc of closing) {
      if (doc.modified || doc.saving) {
        doc.disk = 'changed'
        continue
      }
      this.pages.splice(this.pages.indexOf(doc), 1)
      doc.model?.dispose()
    }
    this.history = this.history.filter(
      (p) => typeof p !== 'string' || (p !== path && !p.startsWith(path + '/')),
    )
    this.at = Math.min(this.at, this.history.length - 1)
    if (this.current && !this.pages.includes(this.current)) this.show(this.pages.at(-1))
    else this.draw()
  }
  get dirty() {
    return this.docs.some((d) => d.modified)
  }
  get saving() {
    return this.docs.some((d) => d.saving)
  }
  focus() {
    if (this.reviewing) this.diff.focus()
    else if (this.terminal) this.terminal.focus()
    else if (this.preview) this.preview.focus()
    else if (this.reader) this.reader.focus()
    else this.editor?.focus()
  }
  get canPreview() {
    return previewable(this.current)
  }
  togglePreview() {
    const doc = this.current
    if (!doc || !previewable(doc)) return
    doc.preview = !doc.preview
    this.show(doc, undefined, false)
  }
  sendKey(key: PadKey) {
    const editor = this.editor
    if (!editor?.hasTextFocus() || !this.current?.model || this.preview) return
    const commands: Partial<Record<PadKey, string>> = {
      Escape: 'cancelSelection',
      Tab: 'tab',
      Outdent: 'outdent',
      ArrowDown: 'cursorDown',
      ArrowLeft: 'cursorLeft',
      ArrowRight: 'cursorRight',
      ArrowUp: 'cursorUp',
      Undo: 'undo',
      Redo: 'redo',
    }
    if (key === 'Escape') editor.trigger('keyboard', 'hideSuggestWidget', {})
    const command = commands[key]
    if (command && (!this.current.readonly || key === 'Escape' || key.startsWith('Arrow')))
      editor.trigger('keyboard', command, {})
  }

  command(name: string) {
    if (!this.current?.model) return
    if (this.preview) this.togglePreview()
    this.editor?.focus()
    this.editor?.trigger('menu', name, {})
  }
  editorCommands(): Item[] {
    if (!this.editor || !this.engine || !this.current?.model || this.preview) return []
    return this.engine.paletteItems(this.editor, this.current.readonly)
  }
  editItems(): Item[] {
    if (this.terminal) return this.terminal.editItems()
    if (this.reader) return this.reader.editItems()
    const page = this.current
    const model = page?.model
    const edit = !!model && !page.readonly
    const command = (name: string) => () => {
      if (this.current === page) this.command(name)
    }
    return [
      ['Undo', command('undo'), 'Ctrl+Z', edit && model.canUndo()],
      ['Redo', command('redo'), 'Ctrl+Y', edit && model.canRedo()],
      null,
      ['Cut', command('editor.action.clipboardCutAction'), 'Ctrl+X', edit],
      ['Copy', command('editor.action.clipboardCopyAction'), 'Ctrl+C', !!model],
      [
        'Paste',
        () => {
          if (!edit || this.current !== page || !this.editor) return
          if (this.preview) this.togglePreview()
          const editor = this.editor
          const version = model.getVersionId()
          editor.focus()
          void pasteText((text) => {
            if (editor.hasTextFocus() && editor.getModel() === model && model.getVersionId() === version)
              editor.trigger('keyboard', 'paste', { text })
          }, shortcutLabel('Ctrl+V'))
        },
        'Ctrl+V',
        edit,
      ],
      ['Select All', command('editor.action.selectAll'), 'Ctrl+A', !!model],
      null,
      ['Find', () => this.find(), 'Ctrl+F', !!page],
      ['Replace', command('editor.action.startFindReplaceAction'), 'Ctrl+H', edit],
    ]
  }
  find() {
    if (this.preview) this.togglePreview()
    if (this.reader) this.reader.focusSearch()
    else this.command('actions.find')
  }
  configure(font: number, tabSize: number | undefined, wrapping: Doc['wordWrap']) {
    if (this.defaultFont !== font) {
      this.font = this.defaultFont = font
      this.reader?.font(font)
      this.editor?.updateOptions({ fontSize: font, lineHeight: font + 8 })
    }
    if (this.defaultWrap !== wrapping) {
      this.defaultWrap = wrapping
      for (const doc of this.docs) doc.wordWrap = undefined
      const wordWrap = this.wordWrap
      if (wordWrap !== undefined) this.editor?.updateOptions({ wordWrap })
    }
    if (this.tabSize !== tabSize) {
      this.tabSize = tabSize
      for (const doc of this.docs) {
        if (tabSize === undefined) doc.model?.detectIndentation(true, 4)
        else doc.model?.updateOptions({ tabSize })
      }
      this.draw()
    }
  }
  zoom(delta: number) {
    if (this.preview) return this.preview.zoom(delta)
    this.font = delta ? Math.min(30, Math.max(10, this.font + delta)) : this.defaultFont
    this.editor?.updateOptions({ fontSize: this.font, lineHeight: this.font + 8 })
    this.reader?.font(this.font)
  }
  get wordWrap(): Doc['wordWrap'] {
    const doc = this.current
    if (!doc?.model || doc.preview) return
    return doc.wordWrap ?? this.defaultWrap ?? (doc.model.getLanguageId() === 'markdown' ? 'on' : 'off')
  }
  wrap() {
    const doc = this.current
    const wordWrap = this.wordWrap
    if (!doc || wordWrap === undefined) return
    doc.wordWrap = wordWrap === 'on' ? 'off' : 'on'
    this.editor?.updateOptions({ wordWrap: doc.wordWrap })
  }
  review(source: Review) {
    this.serial++
    byId('busy').textContent = ''
    if (!this.pages.includes(this.diff)) this.pages.push(this.diff)
    this.diff.present(source)
    this.show(this.diff)
  }

  compareDisk() {
    const doc = this.current
    if (doc?.model && !disconnected())
      this.review({ kind: 'disk', path: doc.path, text: doc.model.getValue(), encoding: doc.encoding })
  }

  private show(page?: Page, loc?: Location, record = true, focus = true) {
    const old = this.current
    if (old?.model && !this.preview && this.editor?.getModel() === old.model)
      old.view = this.editor.saveViewState()
    this.preview?.dispose()
    this.preview = undefined
    this.reader?.dispose()
    this.reader = undefined
    if (this.terminal) this.terminal.node.hidden = true
    this.active = page
    this.diff.visible(this.reviewing)
    const doc = this.current
    const terminal = this.terminal
    byId('welcome').hidden = !!page
    byId('terminal-tabs').hidden = !terminal
    if (doc && (loc?.line || loc?.offset !== undefined || loc?.hex)) doc.preview = false
    byId('editor').hidden = !doc?.model || !!doc.preview
    byId('reader').hidden = !doc || !!doc.model || !!doc.preview
    byId('preview').hidden = !doc?.preview
    this.editor?.setModel(doc?.preview ? null : doc?.model || null)
    const target = doc?.path ?? terminal ?? (this.reviewing ? this.diff : undefined)
    if (record && target && this.history[this.at] !== target) {
      this.history.splice(this.at + 1)
      this.history.push(target)
      if (this.history.length > 80) this.history.shift()
      this.at = this.history.length - 1
    }
    if (this.reviewing && focus) this.diff.focus()
    if (terminal) {
      this.lastTerminal = terminal
      terminal.node.hidden = false
      if (focus) terminal.focus()
    }
    if (doc) {
      doc.lastUse = ++this.use
      if (doc.preview) {
        byId('position').textContent = ''
        this.preview = new Preview(doc, (message) => {
          if (doc !== this.current || !doc.preview) return
          report(message)
          this.togglePreview()
        })
      } else if (doc.model && this.editor) {
        this.editor.updateOptions({ readOnly: doc.readonly, wordWrap: this.wordWrap })
        this.editor.layout()
        if (doc.view) this.editor.restoreViewState(doc.view)
        if (loc?.line) {
          let column = loc.column || 1
          if (loc.matched && doc.encoding !== 'UTF-8' && loc.line <= doc.model.getLineCount()) {
            const index = doc.model.getLineContent(loc.line).indexOf(loc.matched)
            if (index >= 0) column = index + 1
          }
          this.editor.setSelection({
            startLineNumber: loc.line,
            startColumn: column,
            endLineNumber: loc.line,
            endColumn: column + (loc.columns || 0),
          })
          this.editor.revealLineInCenter(loc.line)
        }
        const pos = this.editor.getPosition()
        if (pos) this.position(pos)
      } else {
        if (loc?.offset !== undefined && doc.follow) doc.follow = false
        doc.anchor = loc?.offset ?? doc.anchor
        this.reader = new Reader(doc, this.font, () => this.draw(), loc?.length)
      }
      if (focus) this.focus()
    }
    this.changed(doc)
    this.draw()
    void win.setTitle(
      [
        doc ? label(nameOf(doc.path)) : (terminal?.title ?? (this.reviewing ? this.diff.title : undefined)),
        doc?.preview && 'Preview',
        this.workspace,
        'FairEdit',
      ]
        .filter(Boolean)
        .join(' — '),
    )
  }

  private keep(doc: Doc, kept: boolean) {
    if (!this.pages.includes(doc) || doc.modified || doc.saving) return
    if (kept) doc.kept ??= 'K'
    else {
      doc.kept = undefined
      doc.lastUse = ++this.use
      const available = this.browsing()
      if (available.length > browsingTabs) return this.remove([available[0]])
    }
    this.draw()
  }

  // Recency determines which slot to reuse, never the order of the strip.
  private browsing() {
    return this.docs.filter((d) => !d.kept && !d.modified && !d.saving).sort((a, b) => a.lastUse - b.lastUse)
  }

  async open(path: string, loc?: Location & { keep?: boolean }, encoding?: string, record = true) {
    const old = this.docs.find((doc) => doc.path === path)
    if (loc?.hex && old?.mode !== 'hex') {
      if (old?.modified) {
        report('Save your changes before switching to Hex View.')
        return
      }
      encoding = 'Binary'
    }
    if (encoding && old?.saving) return
    if (
      encoding &&
      old?.modified &&
      (await promptUser('Discard changes?', path, 'Discard and reopen')) === null
    )
      return
    const id = ++this.serial
    if (!encoding && old) {
      if (loc?.keep) old.kept ??= 'K'
      byId('busy').textContent = ''
      this.show(old, loc, record)
      void this.checkDisk()
      return
    }
    const previousVersion = old?.model?.getVersionId()
    byId('busy').textContent = 'Opening ' + label(nameOf(path))
    try {
      const data = await rpc<FileInfo>('open', {
        path,
        encoding: encoding === 'auto' ? undefined : encoding,
        logHint: true,
      })
      if (this.serial !== id || old?.model?.getVersionId() !== previousVersion) return
      let model: Doc['model']
      if (data.mode === 'editor') {
        const engine = this.engine ?? (await import('./editor'))
        if (this.serial !== id || old?.model?.getVersionId() !== previousVersion) return
        if (!this.editor) {
          this.engine = engine
          this.editor = engine.makeEditor(byId('editor'), this.theme, () => this.editItems())
          if (ipad)
            this.editor.onDidLayoutChange(() => {
              const cursor = this.editor?.getPosition()
              if (cursor && this.editor?.hasTextFocus()) this.editor.revealPosition(cursor)
            })
          this.editor.onDidChangeCursorPosition((e) => this.position(e.position))
          this.editor.updateOptions({
            fontSize: this.font,
            lineHeight: this.font + 8,
          })
        }
        model = engine.createModel(path, data.text ?? '')
        if (this.tabSize !== undefined) model.updateOptions({ tabSize: this.tabSize })
      }
      // Re-evaluate eligibility after all asynchronous work. A file can be
      // edited or kept while the next remote file is still opening.
      const kept = old?.kept ?? (loc?.keep ? 'K' : undefined)
      const available = this.browsing()
      const full = this.docs.length >= maxDocuments
      const reuse = full || (!kept && available.length >= browsingTabs)
      const replaced = old ?? (reuse ? available[0] : undefined)
      if (old && !this.pages.includes(old)) {
        model?.dispose()
        return
      }
      if (!replaced && full) {
        model?.dispose()
        return report('Close a tab to open another file.')
      }
      const doc: Doc = {
        ...data,
        kept,
        lastUse: 0,
        text: undefined,
        path,
        model,
        wordWrap: old?.wordWrap,
        saved: model?.getAlternativeVersionId() || 0,
        modified: false,
        follow: data.mode === 'viewer' && (logName(path) || data.logHint) ? true : undefined,
        preview: !!data.image && encoding !== 'Binary' && !loc?.hex,
      }
      doc.model?.onDidChangeContent(() => {
        const modified = doc.model!.getAlternativeVersionId() !== doc.saved
        if (modified !== doc.modified) {
          doc.modified = modified
          if (modified) doc.kept ??= 'K'
          this.draw()
        }
      })
      if (replaced) this.pages[this.pages.indexOf(replaced)] = doc
      else this.pages.push(doc)
      this.show(doc, loc, record)
      replaced?.model?.dispose()
    } catch (e) {
      if (id === this.serial) report(e)
    } finally {
      if (this.serial === id) byId('busy').textContent = ''
    }
  }

  suspend() {
    this.reader?.suspend()
    this.pendingChecks.clear()
    // A reply from the previous connection must not touch a resumed tab.
    this.checking = new Set()
  }

  reconnect() {
    // A terminal or review can be active while several editors have drafts.
    // Queue those first, then the visible file if it is clean.
    for (const doc of this.docs.sort((a, b) => b.lastUse - a.lastUse)) {
      if (doc.modified || doc.saving) this.pendingChecks.add(doc)
    }
    if (this.current?.disk) this.draw() // Restore Compare even if the conflict is unchanged.
    if (this.current) this.pendingChecks.add(this.current)
    this.runChecks()
  }

  checkDisk() {
    if (disconnected()) return
    if (this.current && !this.current.follow) this.pendingChecks.add(this.current)
    this.runChecks()
  }

  private runChecks() {
    for (const doc of this.pendingChecks) {
      if (disconnected() || this.checking.size >= 2) return
      if (doc.saving || this.checking.has(doc)) continue
      this.pendingChecks.delete(doc)
      if (!this.pages.includes(doc)) continue
      if (doc.follow) {
        if (doc === this.current) this.reader?.reconnect()
        continue
      }
      this.checking.add(doc)
      void this.checkVersion(doc, this.checking)
    }
  }

  private async checkVersion(doc: Doc, checking: Set<Doc>) {
    const { path, version, follow } = doc
    let disk: Doc['disk']
    try {
      const info = await rpc<{ version: string; size: string }>('stat', { path, kind: doc.mode })
      // Browsing a paused log still uses the prefix observed before pausing.
      const changed =
        follow === false
          ? doc.disk === 'changed' || Number(info.size) < Number(doc.size)
          : version !== info.version
      if (changed) disk = 'changed'
    } catch {
      disk = 'unknown'
    }
    if (checking !== this.checking || disconnected()) return
    checking.delete(doc)
    if (this.pages.includes(doc) && doc.path === path && doc.version === version && doc.follow === follow) {
      if (doc.saving) this.pendingChecks.add(doc)
      else if (doc.disk !== disk) {
        doc.disk = disk
        this.draw()
      }
    }
    this.runChecks()
  }
  async save() {
    const doc = this.current
    if (!doc?.model || doc.readonly || !doc.modified || doc.saving) return
    const normalize = doc.ending === 'Mixed'
    if (normalize) {
      const ending = doc.model.getEOL() === '\n' ? 'LF' : 'CRLF'
      if (
        (await promptUser(
          'Normalize line endings?',
          label(doc.path) + ' contains mixed line endings. Saving will convert them to ' + ending + '.',
          'Convert and save',
        )) === null
      )
        return
    }
    doc.saving = true
    this.draw()
    // Undo must be able to return to the exact snapshot sent for saving.
    doc.model.pushStackElement()
    const version = doc.model.getAlternativeVersionId()
    try {
      const result = await rpc<{ version: string; size: string; ending: string }>('save', {
        path: doc.path,
        text: doc.model.getValue(),
        encoding: doc.encoding,
        version: doc.version,
        normalize,
      })
      doc.saved = version
      doc.kept = 'W'
      doc.ending = result.ending
      doc.version = result.version
      doc.size = result.size
      doc.disk = undefined
      doc.modified = version !== doc.model.getAlternativeVersionId()
      this.saved()
    } catch (e) {
      report(e)
      if (String(e).includes('changed on disk')) doc.disk = 'changed'
    } finally {
      doc.saving = false
      this.runChecks()
      this.draw()
    }
  }
  reload(encoding = 'auto') {
    if (this.current) void this.open(this.current.path, undefined, encoding)
  }
  newTerminal() {
    const terminal = this.terminals.newTab()
    if (!terminal) return
    this.pages.push(terminal)
    this.select(terminal)
  }
  resumeTerminals(views?: TerminalView[]) {
    const added = this.terminals.resume(views)
    if (!added.length) return
    this.pages.push(...added)
    if (!this.active) this.select(added[0])
    else {
      this.lastTerminal ??= added[0]
      this.draw()
    }
  }

  terminalItems(enabled = true, includeTabs = true): Item[] {
    const items: Item[] = [
      ['New Terminal Tab', () => this.newTerminal(), 'Ctrl+Shift+T', enabled && !disconnected()],
    ]
    if (!includeTabs) return items
    for (const tab of this.pages) {
      if (tab instanceof TerminalSession)
        items.push([tab.title, () => this.select(tab), '', true, this.active === tab])
    }
    return items
  }

  async renameTerminal(tab = this.terminal) {
    if (!tab) return
    const name = await promptUser('Rename Terminal', 'Choose a name for this session.', 'Rename', tab.title)
    if (name?.trim() && this.pages.includes(tab)) {
      tab.title = label(Array.from(name.trim()).slice(0, 64).join(''))
      tab.node.setAttribute('aria-label', tab.title)
      if (this.active === tab) this.show(tab, undefined, false)
      else this.draw()
    }
  }

  private select(page: Page) {
    if (!this.pages.includes(page)) return
    if (isDoc(page)) return void this.open(page.path)
    this.serial++
    byId('busy').textContent = ''
    if (this.active === page) page.focus()
    else this.show(page)
  }

  back(delta: number) {
    const item = this.history[this.at + delta]
    if (!item) return
    this.at += delta
    if (typeof item === 'string') void this.open(item, undefined, undefined, false)
    else {
      this.serial++
      byId('busy').textContent = ''
      this.show(item, undefined, false)
    }
  }
  cycle(delta: number) {
    if (!this.active || !this.pages.length) return
    this.select(this.pages[(this.pages.indexOf(this.active) + delta + this.pages.length) % this.pages.length])
  }
  close(page = this.active) {
    if (page) return this.closeTabs(page, [page])
  }

  private tabMenu(e: MouseEvent, node: HTMLElement, page: Page) {
    e.preventDefault()
    const terminal = page instanceof TerminalSession
    const items: Item[] = []
    if (terminal) {
      items.push(
        ['New Terminal Tab', () => this.newTerminal(), 'Ctrl+Shift+T', !disconnected()],
        ['Rename Terminal…', () => this.renameTerminal(page)],
        null,
      )
    } else if (isDoc(page)) {
      items.push(this.keepItem(page), null)
    }
    items.push(
      [
        terminal ? 'End Terminal' : 'Close',
        () => this.close(page),
        terminal ? '' : 'Ctrl+W',
        terminal ? !disconnected() : !isDoc(page) || !page.saving,
      ],
      ...this.groupItems(page),
    )
    contextMenu(items, e.clientX, e.clientY, node)
  }

  private keepItem(page: Doc): Item {
    return ['Keep Open', () => this.keep(page, !page.kept), '', !page.modified && !page.saving, !!page.kept]
  }

  tabCommands(): Item[] {
    if (!this.active) return []
    const items = this.groupItems(this.active)
    if (this.pages.length > 1)
      items.push(
        ['Next Tab', () => this.cycle(1), 'Ctrl+Tab'],
        ['Previous Tab', () => this.cycle(-1), 'Ctrl+Shift+Tab'],
      )
    if (this.current) items.unshift(this.keepItem(this.current))
    return items
  }

  private groupItems(page: Page): Item[] {
    const others = this.pages.filter((p) => p !== page)
    const right = this.pages.slice(this.pages.indexOf(page) + 1)
    const all = this.pages.slice()
    return [
      ['Close Others', () => this.closeTabs(page, others), '', !!others.length],
      ['Close to the Right', () => this.closeTabs(page, right), '', !!right.length],
      ['Close All', () => this.closeTabs(page, all)],
    ]
  }

  private async closeTabs(target: Page, tabs: Page[]) {
    // Resolve the entire action before removing anything. A shell may exit
    // independently while the menu or the confirmation is open.
    if (!this.pages.includes(target)) return
    const closing = tabs.filter((p) => this.pages.includes(p))
    const shells = closing.filter((p) => p instanceof TerminalSession)
    const dirty = closing.filter((p): p is Doc => isDoc(p) && p.modified)
    if (shells.length && disconnected()) return report('Reconnect to end a terminal.')
    if (closing.some((p) => isDoc(p) && p.saving)) return report('Wait for saving to finish.')
    const warnings: string[] = []
    if (dirty.length) {
      const names = dirty
        .slice(0, 2)
        .map((d) => label(d.path))
        .join(', ')
      const more = dirty.length > 2 ? ' and ' + (dirty.length - 2) + ' more' : ''
      warnings.push('Discard unsaved changes in ' + names + more + '.')
    }
    if (shells.length === 1) warnings.push('End ' + shells[0].title + ' and its attached jobs.')
    if (shells.length > 1) warnings.push('End ' + shells.length + ' terminals and their attached jobs.')
    if (warnings.length) {
      const single = dirty.length ? 'Discard changes?' : 'End ' + shells[0].title + '?'
      const title = closing.length > 1 ? 'Close ' + closing.length + ' tabs?' : single
      const end = shells.length === 1 ? 'End Terminal' : 'End Terminals'
      const action = dirty.length ? 'Discard and Close' : end
      if ((await promptUser(title, warnings.join(' '), action)) === null) return this.focus()
      if (!this.pages.includes(target) || (shells.length && disconnected())) return
    }
    this.serial++
    byId('busy').textContent = ''
    this.remove(
      closing.filter((tab) => this.pages.includes(tab)),
      true,
    )
  }

  private remove(tabs: Page[], endShells = false) {
    const closed = new Set(tabs)
    const i = this.pages.findIndex((p) => closed.has(p))
    if (i < 0) return
    this.pages = this.pages.filter((p) => !closed.has(p))
    const keep = (item: Destination) => typeof item === 'string' || !closed.has(item)
    this.at = this.history.slice(0, this.at + 1).filter(keep).length - 1
    this.history = this.history.filter(keep)
    if (this.lastTerminal && closed.has(this.lastTerminal))
      this.lastTerminal = this.pages.findLast(
        (entry): entry is TerminalSession => entry instanceof TerminalSession,
      )
    // Remove all tab identities first so terminal exit callbacks are harmless.
    if (endShells) {
      for (const tab of tabs) if (tab instanceof TerminalSession) tab.close(true)
    }
    if (this.active && closed.has(this.active)) {
      // A job can finish while the user types in the panel or the search box.
      const focused = document.activeElement
      const focusNext =
        !focused ||
        focused === document.body ||
        byId('tabs').contains(focused) ||
        byId('review').contains(focused)
      const last = this.history[this.at]
      const prior =
        this.reviewing || this.terminal
          ? this.pages.find((page) => (isDoc(page) ? page.path === last : page === last))
          : undefined
      this.show(prior || this.pages[i] || this.pages[i - 1], undefined, true, focusNext)
    } else {
      this.draw()
    }
    if (closed.has(this.diff)) this.diff.reset()
    for (const tab of tabs) if (isDoc(tab)) tab.model?.dispose()
  }

  private draw() {
    const tabs = byId('tabs')
    const scroll = tabs.scrollLeft
    tabs.replaceChildren()
    const count = this.terminals.tabCount
    const badge = byId('terminal-count')
    badge.hidden = count === 0
    badge.textContent = count ? String(count) : ''
    const rail = byId<HTMLButtonElement>('rail-term')
    rail.classList.toggle('selected', !!this.terminal)
    rail.title = rail.disabled
      ? 'Open a folder to use terminal tabs'
      : count
        ? 'Terminal Tabs (' + count + ') · Shift+Click for a new terminal'
        : 'New Terminal Tab (Ctrl+Shift+T)'
    if (ipad) rail.title = rail.title.replace('Ctrl+', 'Cmd+')
    rail.setAttribute('aria-label', rail.title)
    byId('new-terminal').hidden = !count
    for (const page of this.pages) {
      const node = element('div', 'tab' + (page === this.active ? ' active' : ''))
      node.setAttribute('role', 'tab')
      node.setAttribute('aria-selected', String(page === this.active))
      node.tabIndex = 0
      node.onclick = (e) => {
        if (e.detail === 2 && isDoc(page)) this.keep(page, true)
        else this.select(page)
      }
      node.oncontextmenu = (e) => this.tabMenu(e, node, page)
      node.onkeydown = (e) => {
        if (e.key === 'Enter' && e.target === node) {
          e.preventDefault()
          this.select(page)
        }
      }
      node.onauxclick = (e) => {
        if (e.button === 1) void this.close(page)
      }
      const x = element('button')
      if (page instanceof DiffView) {
        node.classList.add('diff-tab')
        node.title = page.title + ' · Read-only diff'
        node.append(icon('diff', 16), element('span', '', page.title))
        x.title = 'Close diff (Ctrl+W)'
      } else if (page instanceof TerminalSession) {
        node.classList.add('terminal-tab')
        node.title = page.title + ' · ' + page.status
        node.append(icon('terminal', 16), element('span', '', page.title))
        node.ondblclick = () => this.renameTerminal(page)
        x.title = 'End Terminal'
      } else {
        node.classList.add('file-tab')
        const state = page.modified ? 'dirty' : (page.kept ?? 'R')
        node.dataset.state = state
        node.title = label(page.path)
        let description = node.title + ' · ' + tabStates[state]
        node.append(fileIcon(page.path), fileLabel(page.path))
        if (page.readonly) node.append(icon('lock', 11))
        if (page.disk) {
          const changed = page.disk === 'changed'
          const warning = element('span', 'tab-disk', changed ? '!' : '?')
          warning.title = changed ? 'Changed on disk' : 'Could not check the file on disk'
          description += ' · ' + warning.title
          node.append(warning)
        }
        node.setAttribute('aria-label', description)
        const badge = element('span', 'tab-state', page.modified ? '●' : state)
        badge.title = tabStates[state]
        node.append(badge)
        x.title = 'Close (Ctrl+W)'
      }
      if (ipad) x.title = x.title.replace('Ctrl+', 'Cmd+')
      x.setAttribute('aria-label', x.title)
      x.append(icon('x', 14))
      x.onclick = (e) => {
        e.stopPropagation()
        void this.close(page)
      }
      node.append(x)
      tabs.append(node)
    }
    const current = this.current
    if (!this.active) {
      const node = element('div', 'tab active')
      if (this.host) node.append(icon('remote', 16), element('span', '', 'SSH · ' + this.host))
      else node.append(mark(18), 'Welcome')
      tabs.append(node)
    }
    const save = byId<HTMLButtonElement>('save')
    save.hidden = !current || current.readonly
    save.disabled = !current?.modified || current.saving === true
    byId('toggle-preview').hidden = !previewable(current)
    byId('preview-action').textContent = current?.preview
      ? current.image
        ? 'Hex View'
        : 'Source'
      : 'Preview'
    byId('toggle-preview').setAttribute('aria-pressed', String(!!current?.preview))
    byId('find').hidden = !current
    tabs.scrollLeft = scroll
    tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    byId<HTMLButtonElement>('back').disabled = this.at < 1
    byId<HTMLButtonElement>('forward').disabled = this.at >= this.history.length - 1
    const crumbs = byId('crumbs')
    crumbs.hidden = !current
    crumbs.replaceChildren()
    if (current) {
      const names = current.path.split('/')
      names.forEach((name, i) => {
        const part = element('span')
        if (i) part.append(icon('collapsed', 14))
        if (i === names.length - 1) part.append(fileIcon(current.path))
        part.append(label(name))
        crumbs.append(part)
      })
      if (current.disk === 'unknown') {
        const retry = element('button', 'warning', 'Could not check file · Retry')
        retry.onclick = () => this.checkDisk()
        crumbs.append(retry)
      } else if (current.disk === 'changed') {
        if (current.model && !disconnected()) {
          const compare = element('button', 'warning', 'Changed on disk · Compare')
          compare.onclick = () => this.compareDisk()
          crumbs.append(compare)
        }
        const reload = element(
          'button',
          'warning',
          current.model && !disconnected() ? 'Reload' : 'Changed on disk · Reload',
        )
        reload.onclick = () => this.reload()
        crumbs.append(reload)
      }
    }
    const opt = current?.model?.getOptions()
    byId('read-only').hidden = !current?.readonly && !this.reviewing
    byId('read-only').title = current?.readOnlyReason || current?.reason || ''
    byId('size').textContent = current ? sizeLabel(Number(current.size)) : ''
    byId('spaces').textContent = opt ? (opt.insertSpaces ? 'Spaces: ' : 'Tab Size: ') + opt.tabSize : ''
    byId('ending').textContent = current?.model
      ? current.ending === 'Mixed' || current.ending === 'CR'
        ? current.ending
        : current.model.getEOL() === '\n'
          ? 'LF'
          : 'CRLF'
      : ''
    byId('encoding').hidden = byId('syntax').hidden = !current
    if (!current) {
      byId('position').textContent = this.terminal?.status ?? ''
      return
    }
    byId('encoding').textContent = current.encoding + (current.bom ? ' BOM' : '')
    byId('encoding').title = current.reason + ' · Reopen with Encoding'
    const lang = current.model?.getLanguageId() ?? 'plaintext'
    const display: Record<string, string> = {
      typescript: 'TypeScript',
      javascript: 'JavaScript',
      json: 'JSON',
      html: 'HTML',
      css: 'CSS',
      yaml: 'YAML',
      plaintext: 'Plain Text',
      cpp: 'C/C++',
      sql: 'SQL',
      xml: 'XML',
    }
    byId('language').textContent = current.preview
      ? current.image?.toUpperCase() || 'Markdown Preview'
      : current.mode === 'hex'
        ? 'Hex'
        : current.mode === 'viewer'
          ? 'Large File'
          : display[lang] || lang.replace(/^./, (s) => s.toUpperCase())
  }
}
