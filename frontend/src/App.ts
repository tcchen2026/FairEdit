import { ipad, installKeyboard } from './ipad'
import { win } from './window'
import { rpc, selectWorkspace, Recent, Workspace } from './client'
import { Connection } from './Connection'
import { CommandPalette, type CommandGroup } from './CommandPalette'
import { copyText } from './clipboard'
import { Recents, remoteChoice, fullPath } from './Recent'
import { action, byId, label, promptUser, report, splitter } from './dom'
import { themes, Theme } from './theme'
import { FileActions } from './FileActions'
import { Explorer } from './Explorer'
import { GitView } from './Git'
import { bindMenus, Item } from './Menu'
import { PortsView } from './Ports'
import { SearchView } from './Search'
import { Tabs } from './Tabs'
import { Settings } from './Settings'

const encodings = [
  'UTF-8',
  'UTF-16LE',
  'UTF-16BE',
  'GB18030',
  'Big5',
  'Shift_JIS',
  'EUC-JP',
  'EUC-KR',
  'Windows-1252',
  'Windows-1251',
  'ISO-8859-1',
  'ISO-8859-2',
  'KOI8-R',
  'Binary',
]
const panels = {
  Explorer: 'explorer',
  Search: 'search-panel',
  'Source Control': 'git-panel',
  SSH: 'ssh-panel',
}
type Panel = keyof typeof panels

export class App {
  private readonly defaultTheme: Theme = 'Graphite'
  private theme: Theme = this.defaultTheme
  private panel: Panel = 'Explorer'
  private folder = false
  private workspace?: Workspace
  private requestedFile?: { root: string; file: string }
  private recent = new Recents((entry) => this.openRecent(entry))
  private picking = false
  private side = byId('side')
  private palette = new CommandPalette(() => this.commandGroups())
  private tabs = new Tabs(
    this.theme,
    (d) => {
      this.palette.close()
      this.explorer.setActive(d?.path || '')
      this.git.select(this.tabs.reviewing ? this.tabs.diff.selected : undefined)
      if (!d && !this.tabs.terminal && !this.tabs.reviewing) void this.recent.refresh()
    },
    () => this.git.changed(),
    () => void this.git.refresh(),
    {
      root: () => (this.folder ? this.workspace?.root : undefined),
      known: (name): boolean => this.explorer.known(name),
      reveal: (path) => {
        this.showPanel('Explorer')
        this.explorer.reveal(path)
      },
    },
  )
  private terminal = this.tabs.terminals
  private files = new FileActions(
    this.tabs,
    () => this.workspace,
    () => {
      this.explorer.refresh()
      this.git.changed()
      void this.recent.refresh()
      if (this.panel === 'Search' && !this.side.hidden) void this.search.refresh()
    },
  )
  private explorer = new Explorer(
    (path, keep) => this.tabs.open(path, { keep }),
    this.files,
    () => {
      this.git.changed()
      void this.tabs.checkDisk()
    },
  )
  private git = new GitView(
    (source) => this.tabs.review(source),
    (info, manual) => {
      this.explorer.setGit(info)
      if (manual) this.tabs.diff.updateStatus(info)
    },
  )
  private search = new SearchView((path, loc) => this.tabs.open(path, loc))
  readonly ports = new PortsView()

  private settings = new Settings((values) => {
    this.switchTheme(values['workbench.colorTheme'] ?? this.defaultTheme)
    this.tabs.configure(values['editor.fontSize'] ?? 14, values['editor.tabSize'], values['editor.wordWrap'])
    this.terminal.fontSize(values['terminal.integrated.fontSize'] ?? 14)
    this.search.limit(values['search.maxFileSize'] ?? 32 * 1024 * 1024)
  }, this.defaultTheme)

  private connection = new Connection(
    this.recent,
    (path) => void this.tabs.open(path),
    () => this.leave(),
    (ws, restoring) => this.applyWorkspace(ws, restoring),
    () => {
      this.palette.close()
      this.tabs.suspend()
      this.terminal.suspend()
      this.ports.suspend()
      this.search.stop()
      this.git.reset(false)
    },
  )

  constructor() {
    if (ipad)
      installKeyboard(
        (key) => {
          if (!this.terminal.sendKey(key)) this.tabs.sendKey(key)
        },
        (text) => this.terminal.sendKey('Control', text),
      )
    this.settings.reset()
    this.folderControls()
    this.showPanel('Explorer', ipad && innerWidth < 820)
    if (ipad) {
      const narrow = matchMedia('(max-width: 719px)')
      const collapse = () => {
        if (narrow.matches && !this.side.hidden) this.showPanel(this.panel, true)
      }
      narrow.addEventListener('change', collapse)
      document.querySelector('main')!.addEventListener('pointerdown', collapse, true)
    }
    this.bindButtons()
    bindMenus((name) => {
      const items = this.items(name)
      if (name === 'View')
        items.unshift(['Command Palette…', () => this.palette.show(), 'Ctrl+Shift+P'], null)
      return items
    })
    window.addEventListener('keydown', (e) => this.shortcuts(e), true)
    window.addEventListener('focus', () => {
      void this.tabs.checkDisk()
      void this.recent.refresh()
    })
    void this.connection.init().then((remote) => {
      if (remote && this.connection.remote) this.tabs.setHost(this.connection.remote)
      else {
        void this.recent.refresh()
        void this.pick('startup')
      }
    })
  }

  private bindButtons() {
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-open]')) {
      button.onclick = () => this.pick(button.dataset.open === 'folder' ? 'folder' : 'file')
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-panel]')) {
      button.onclick = () => this.showPanel(button.dataset.panel as Panel, true)
    }
    action('dismiss', () => (byId('toast').hidden = true))
    action('quick', () => (this.folder ? this.startSearch('name') : this.pick('folder')))
    action('quick-ssh', () => this.connection.dialogOpen())
    action('quick-search', () => this.startSearch('text'))
    action('quick-terminal', () => this.terminal.show())
    action('save', () => this.tabs.save())
    action('find', () => this.tabs.find())
    action('toggle-preview', () => this.tabs.togglePreview())
    action('new-file', () => this.create())
    action('new-folder', () => this.create(true))
    action('refresh', () => this.refresh())
    action('back', () => this.tabs.back(-1))
    action('forward', () => this.tabs.back(1))
    action('toggle-side', () => this.showPanel(this.panel, true))
    action('toggle-panel', () => this.toggleTerminal())
    action('git-label', () => this.showPanel('Source Control'))
    const header = document.querySelector('header')!
    header.onmousedown = (event) => {
      if (ipad || event.button !== 0 || (event.target as Element).closest('button')) return
      event.preventDefault()
      if (event.detail === 2) void win.toggleMaximize()
      else void win.drag()
    }
    action('minimize', () => win.minimize())
    action('maximize', () => win.toggleMaximize())
    action('close', () => this.quit())
    splitter('split-side', () => {
      const w = this.side.offsetWidth
      return (dx) => (this.side.style.width = Math.min(innerWidth / 2, Math.max(165, w + dx)) + 'px')
    })
    splitter('split-panel', () => {
      const panel = byId('terminal-panel'),
        h = panel.offsetHeight
      return (_, dy) => (panel.style.height = Math.max(110, Math.min(innerHeight * 0.6, h - dy)) + 'px')
    })
  }
  private switchTheme(theme: Theme) {
    this.theme = theme
    byId('root').className = 'app ' + theme
    this.tabs.color(theme)
    this.terminal.color(theme)
  }
  private folderControls() {
    for (const el of document.querySelectorAll<HTMLElement>('[data-folder]')) el.hidden = !this.folder
    for (const el of document.querySelectorAll<HTMLButtonElement>(
      '[data-panel]:not([data-panel=Explorer]),#refresh,#root-row,#rail-term',
    ))
      el.disabled = !this.folder
  }
  private showPanel(panel: Panel, toggle = false) {
    if (!this.folder && panel !== 'Explorer') return
    this.side.hidden = toggle && this.panel === panel && !this.side.hidden
    this.panel = panel
    for (const [name, id] of Object.entries(panels)) byId(id).hidden = name !== panel
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-panel]')) {
      const active = !this.side.hidden && button.dataset.panel === panel
      button.classList.toggle('active', active)
      button.setAttribute('aria-pressed', String(active))
    }
    if (!this.side.hidden && panel === 'Search') this.search.focus()
    if (!this.side.hidden && panel === 'SSH') void this.ports.refresh()
    this.explorer.watch()
  }
  private startSearch(kind: 'name' | 'text' | 'hex') {
    if (!this.folder) return
    this.showPanel('Search')
    this.search.focus(kind)
  }
  private toggleTerminal() {
    if (!this.folder) return
    if (this.terminal.visible) {
      this.terminal.hide()
      this.tabs.focus()
    } else void this.terminal.show()
  }
  private refresh() {
    if (this.folder) {
      if (this.panel === 'Search' && !this.side.hidden) void this.search.refresh()
      else void rpc('clearSearchCache').catch(report)
      if (this.panel === 'SSH' && !this.side.hidden) void this.ports.refresh()
    }
    this.explorer.refresh()
    void this.git.refresh()
    void this.tabs.checkDisk()
  }
  private async create(folder = false) {
    if (this.folder) await this.files.create(folder)
  }
  private async leave(): Promise<boolean> {
    if (this.files.busy) {
      report('Wait for the current file operation to finish.')
      return false
    }
    if (document.querySelector('dialog[open]')) return false
    if (this.tabs.saving) {
      report('Wait for saving to finish.')
      return false
    }
    if (!this.tabs.dirty && (ipad || !this.terminal.count)) return true
    const body = [
      this.tabs.dirty ? 'Unsaved edits will be discarded.' : '',
      this.terminal.count
        ? ipad || this.connection.offline
          ? 'Remote terminals stay with the server session.'
          : 'Running ' + (this.connection.remote ? 'remote' : 'local') + ' terminals will close.'
        : '',
    ]
      .join(' ')
      .trim()
    return (await promptUser('Close workspace?', body, 'Close workspace')) !== null
  }
  async quit() {
    if (this.picking || !(await this.leave())) return win.keep()
    await this.connection.end()
    await win.destroy()
  }
  selectSession(session: number) {
    this.connection.selectExisting(session)
  }
  revealFile(root: string, file: string) {
    if (this.workspace?.root === root && !this.workspace.only && !this.connection.offline)
      void this.tabs.open(file)
    else this.requestedFile = { root, file }
  }
  private async openRecent(item: Recent) {
    const ws = this.workspace
    if (
      ws &&
      !this.connection.offline &&
      item.host === (ws.remote ?? null) &&
      ws.root === item.root &&
      (!ws.only || ws.only === item.file)
    ) {
      if (item.file) void this.tabs.open(item.file)
      return
    }
    if (item.host) {
      const choice = remoteChoice(item)
      if (!this.connection.remote) return this.connection.launchHost({ host: item.host, ...choice })
      if (item.host === this.connection.remote) return this.connection.change(choice)
      return
    }
    if (!this.connection.remote) await this.pick('recent', item)
  }
  private async pick(mode: 'file' | 'folder' | 'startup' | 'recent', recent?: Recent) {
    if (this.connection.remote) return this.connection.browse()
    if (this.picking) return
    this.picking = true
    try {
      const next = await selectWorkspace(mode, { recent }, () => this.leave())
      if (!next) return
      if ('focused' in next) {
        if (!this.workspace) await win.destroy()
        return
      }
      if ('open' in next) {
        void this.tabs.open(next.open)
        return
      }
      this.applyWorkspace(next)
      if (recent?.file && !next.only) void this.tabs.open(recent.file)
    } catch (e) {
      report(e)
    } finally {
      this.picking = false
    }
  }
  private applyWorkspace(next: Workspace, restoring = false) {
    this.palette.close()
    this.workspace = next
    if (restoring) this.tabs.reconnect()
    this.settings.reset(next, restoring)
    void this.recent.refresh()
    const requested = this.requestedFile
    this.requestedFile = undefined
    if (requested?.root === next.root && !next.only) queueMicrotask(() => this.tabs.open(requested.file))
    if (restoring) {
      this.explorer.reconnect(next)
      this.git.reset(this.folder)
      if (next.resumed) this.tabs.resumeTerminals(next.terminals)
      else this.terminal.reset()
      void this.ports.attach(next.remote, this.folder)
      if (this.panel === 'Search' && this.folder && !this.side.hidden) void this.search.refresh()
      return
    }
    this.folder = !next.only
    this.folderControls()
    const host = next.remote ? ' [SSH: ' + next.remote + ']' : ''
    this.tabs.reset((next.only ? '' : label(next.name)) + host)
    this.search.reset()
    this.explorer.setWorkspace(next)
    this.git.reset(this.folder)
    this.showPanel('Explorer')
    if (ipad && innerWidth < 720) this.showPanel('Explorer', true)
    void this.ports.attach(next.remote, this.folder)
    byId('workspace-name').textContent = label(next.only || next.name) + host
    byId('quick').title = this.folder ? label(next.root) : 'Open Folder'
    byId('welcome-label').textContent = next.remote
      ? 'SSH · ' + next.remote
      : this.folder
        ? 'Workspace'
        : 'Open file'
    byId('workspace-path').textContent = label(next.root)
    if (next.only) void this.tabs.open(next.only)
    else if (next.terminals?.length) this.tabs.resumeTerminals(next.terminals)
  }
  private commandGroups(): CommandGroup[] {
    const groups: CommandGroup[] = [
      ['File', this.items('File', true)],
      ['View', this.items('View')],
      ['Go', this.items('Go')],
      ['Edit', this.terminal.focusedEdits() ?? this.items('Edit')],
      ['Terminal', this.items('Terminal', true)],
      ['SSH', [...this.connection.menu('palette'), ...this.ports.commands(() => this.showPanel('SSH'))]],
      ['Tab', this.tabs.tabCommands()],
      ['Editor', this.tabs.editorCommands()],
      ['Git', this.git.commands(() => this.showPanel('Source Control'))],
      ['Color Theme', this.items('Theme')],
    ]
    if (this.tabs.current && !this.connection.offline)
      groups.push(['Reopen with Encoding', this.items('Encoding')])
    const ws = this.workspace
    const file = this.tabs.current?.path
    if (ws && file) {
      const path = fullPath({ root: ws.root, host: ws.remote ?? null, file })
      groups.push([
        'File',
        [
          ['Copy File Path', () => copyText(path)],
          ['Copy Relative Path', () => copyText(file)],
        ],
      ])
    }
    if (ws && this.folder) {
      groups.push([
        'Workspace',
        [
          ['Copy Workspace Folder Path', () => copyText(ws.root)],
          ['Search for Hex Bytes', () => this.startSearch('hex'), '', !this.connection.offline],
          [
            'Collapse All Folders',
            () => {
              this.showPanel('Explorer')
              this.explorer.collapse()
            },
          ],
        ],
      ])
    }
    return groups
  }
  private items(name: string, palette = false): Item[] {
    const current = this.tabs.current
    const model = !!current?.model
    const wordWrap = this.tabs.wordWrap
    const online = !this.connection.offline
    const edit = model && !current?.readonly
    const command = (id: string) => () => this.tabs.command(id)
    switch (name) {
      case 'Remote':
        return this.connection.endpointMenu()
      case 'File':
        return [
          ...(!ipad && this.connection.remote
            ? [['New Window (SSH)', () => win.createSSH().catch(report)] as Item]
            : []),
          ...(ipad
            ? []
            : [
                [
                  this.connection.remote ? 'New Window (Local)' : 'New Window',
                  () => win.create().catch(report),
                  'Ctrl+Shift+N',
                ] as Item,
              ]),
          ['New File…', () => this.create(), 'Ctrl+N', this.folder && online && !this.files.busy],
          ['New Folder…', () => this.create(true), '', this.folder && online && !this.files.busy],
          ['Open File…', () => this.pick('file'), 'Ctrl+O'],
          ['Open Folder…', () => this.pick('folder'), 'Ctrl+Shift+O'],
          ['Open Recent…', () => this.recent.show(), 'Ctrl+R'],
          ['Settings…', () => this.settings.show(), 'Ctrl+,'],
          ...(palette ? [] : this.connection.menu()),
          ...this.files.transferItems('.', current?.path),
          [
            'Save',
            () => this.tabs.save(),
            'Ctrl+S',
            online && edit && !!current?.modified && !current?.saving,
          ],
          ['Compare with Disk', () => this.tabs.compareDisk(), '', online && model],
          ['Reopen from Disk', () => this.tabs.reload(), '', online && !!current && !current.saving],
          [
            'Close Tab',
            () => this.tabs.close(),
            'Ctrl+W',
            !!current || !!this.tabs.terminal || this.tabs.reviewing,
          ],
          ...(ipad ? [] : [['Close Window', () => this.quit(), 'Alt+F4'] as Item]),
        ]
      case 'Edit':
        return this.tabs.editItems()
      case 'View':
        return [
          ['Explorer', () => this.showPanel('Explorer'), 'Ctrl+Shift+E'],
          ['Search', () => this.startSearch('text'), 'Ctrl+Shift+F', this.folder && online],
          ['Source Control', () => this.showPanel('Source Control'), 'Ctrl+Shift+G', this.folder],
          ...(this.connection.remote && !palette
            ? [['SSH', () => this.showPanel('SSH'), '', this.folder] as Item]
            : []),
          ['Toggle Sidebar', () => this.showPanel(this.panel, true), 'Ctrl+B'],
          ['Refresh Explorer', () => this.refresh(), 'F5', this.folder && online],
          ['Toggle Preview', () => this.tabs.togglePreview(), 'Ctrl+Shift+V', this.tabs.canPreview],
          ['Word Wrap', () => this.tabs.wrap(), 'Alt+Z', wordWrap !== undefined, wordWrap === 'on'],
          ['Increase Font Size', () => this.tabs.zoom(1), 'Ctrl++'],
          ['Decrease Font Size', () => this.tabs.zoom(-1), 'Ctrl+-'],
          ['Reset Font Size', () => this.tabs.zoom(0), 'Ctrl+0'],
        ]
      case 'Go':
        return [
          ['Go Back', () => this.tabs.back(-1), 'Alt+Left', !byId<HTMLButtonElement>('back').disabled],
          ['Go Forward', () => this.tabs.back(1), 'Alt+Right', !byId<HTMLButtonElement>('forward').disabled],
          ['Go to File…', () => this.startSearch('name'), 'Ctrl+P', this.folder && online],
          ['Go to Line…', command('editor.action.gotoLine'), 'Ctrl+G', model],
        ]
      case 'Terminal':
        return [
          ...this.tabs.terminalItems(this.folder, !palette),
          ['Rename Terminal…', () => this.tabs.renameTerminal(), '', !!this.tabs.terminal],
          ['Show Bottom Terminal', () => this.terminal.show(), '', this.folder],
          ['Toggle Bottom Terminal', () => this.toggleTerminal(), 'Ctrl+J', this.folder],
        ]
      case 'Theme':
        return themes.map((t) => [
          t,
          () => {
            this.switchTheme(t)
            if (!this.connection.remote) void this.settings.setLocalTheme(t)
          },
          '',
          true,
          this.theme === t,
        ])
      case 'Encoding':
        return ['auto', ...encodings].map((enc) => [
          enc === 'auto' ? 'Detect Automatically' : enc,
          () => this.tabs.reload(enc),
          '',
          true,
          current?.encoding === enc,
        ])
      default:
        return []
    }
  }
  private shortcuts(e: KeyboardEvent) {
    if (e.isComposing || document.body.inert || document.querySelector('dialog[open]') || this.picking) return
    const key = e.key.toLowerCase()
    const ctrl = e.ctrlKey || e.metaKey
    const inTerm = e.target instanceof HTMLElement && !!e.target.closest('.terminal-host')
    let run: (() => void) | undefined
    // Physical Control belongs to the PTY on iPad. Command remains available to the workbench.
    if (ipad && inTerm && !e.metaKey) return
    if (!ipad && ctrl && e.shiftKey && !e.altKey && (key === 'n' || e.code === 'KeyN'))
      run = () => {
        if (!e.repeat) void win.create().catch(report)
      }
    else if (ctrl && e.shiftKey && !e.altKey && (key === 'p' || e.code === 'KeyP'))
      run = () => this.palette.show()
    else if (!inTerm && key === 'f1' && !ctrl && !e.altKey && !e.shiftKey) run = () => this.palette.show()
    else if (ctrl && key === ',') run = () => this.settings.show()
    else if (ctrl && e.shiftKey && (key === 't' || e.code === 'Backquote') && this.folder)
      run = () => this.tabs.newTerminal()
    else if (ctrl && (key === 'j' || e.code === 'Backquote')) run = () => this.toggleTerminal()
    // WebKitGTK reports Shift+Tab as key "Unidentified" with code "Tab".
    else if (ctrl && (key === 'tab' || e.code === 'Tab')) run = () => this.tabs.cycle(e.shiftKey ? -1 : 1)
    else if (ctrl && e.shiftKey && key === 'f') run = () => this.startSearch('text')
    else if (ctrl && e.shiftKey && key === 'e')
      run = () => {
        this.showPanel('Explorer')
        byId('tree').focus()
      }
    else if (ctrl && e.shiftKey && key === 'g') run = () => this.showPanel('Source Control')
    else if (inTerm && !ipad) return
    else if (
      ctrl &&
      e.shiftKey &&
      key === 'v' &&
      this.tabs.canPreview &&
      !(e.target instanceof HTMLInputElement)
    )
      run = () => this.tabs.togglePreview()
    else if (key === 'f5') run = () => this.refresh()
    else if (e.altKey && key === 'z') run = () => this.tabs.wrap()
    else if (e.altKey && key === 'arrowleft') run = () => this.tabs.back(-1)
    else if (e.altKey && key === 'arrowright') run = () => this.tabs.back(1)
    else if (ctrl && !e.altKey) {
      switch (key) {
        case 'o':
          run = () => this.pick(e.shiftKey ? 'folder' : 'file')
          break
        case 'r':
          run = () => this.recent.show()
          break
        case 'n':
          if (!e.shiftKey) run = () => this.create()
          break
        case 's':
          run = () => this.tabs.save()
          break
        case 'b':
          run = () => this.showPanel(this.panel, true)
          break
        case 'p':
          run = () => this.startSearch('name')
          break
        case 'f':
          if (!(e.target instanceof HTMLInputElement)) run = () => this.tabs.find()
          break
        case 'w':
          run = () => this.tabs.close()
          break
        case '=':
        case '+':
          run = () => this.tabs.zoom(1)
          break
        case '-':
          run = () => this.tabs.zoom(-1)
          break
        case '0':
          run = () => this.tabs.zoom(0)
          break
      }
    }
    if (run) {
      e.preventDefault()
      e.stopPropagation()
      run()
    }
  }
}
