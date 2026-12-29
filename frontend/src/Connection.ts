import { ipad } from './ipad'
import { win } from './window'
import {
  connectionInfo,
  connectHost,
  Endpoint,
  listen,
  rpc,
  selectWorkspace,
  Selection,
  SSHSession,
  switchWindow,
  Workspace,
} from './client'
import { action, byId, label, promptUser, report } from './dom'
import type { Item } from './Menu'
import { RemotePicker } from './RemotePicker'
import { Sessions } from './Sessions'
import { remoteJoin, type Recents } from './Recent'

const durations = new Map([
  [1800, '30 minutes'],
  [28800, '8 hours'],
  [604800, '7 days'],
])

// The WebView knows the selected host and path, never a resume ticket.
export class Connection {
  private picker = new RemotePicker()
  private current?: Workspace
  private bridge?: number
  private dialog = byId<HTMLDialogElement>('ssh-dialog')
  private button = byId<HTMLButtonElement>('endpoint')
  private endpoint?: Endpoint
  private attached = false
  private connecting = false
  private manual = false
  private background = false
  private resumeHome = false
  private sessions = new Sessions((session) => this.selectSession(session))
  private closing = false
  private established = false
  private timer = 0
  private attempts = 0
  private deadline = 0
  private changingRetention = false
  private updating = false
  private builds = ''
  private noteTimer = 0

  constructor(
    private recent: Recents,
    private openFile: (file: string) => void,
    private leave: () => Promise<boolean>,
    private opened: (ws: Workspace, restoring: boolean) => void,
    private suspend: () => void,
  ) {
    if (ipad) {
      for (const id of ['back-local', 'remote-local']) byId(id).lastChild!.textContent = 'Change SSH Host…'
      window.addEventListener('fair-foreground', (event) =>
        this.foreground((event as CustomEvent<boolean>).detail),
      )
    }
    action('dismiss-version', () => this.dismissNotice())
    action('ssh-cancel', () => this.dialog.close())
    action('retry-ssh', () => this.retryNow())
    action('cancel-retry', () => this.pause())
    action('back-local', () => this.local())
    action('remote-open', () => this.browse())
    action('remote-local', () => this.local())
    const keep = byId<HTMLSelectElement>('ssh-keep')
    for (const [seconds, text] of durations) keep.add(new Option(text, String(seconds)))
    keep.onchange = () => this.setRetention(Number(keep.value))
    action('ssh-link', () => (this.attached ? this.detach() : this.retryNow()))
    action('ssh-update', () => this.updateService())
    this.dialog.onsubmit = (event) => {
      event.preventDefault()
      this.dialog.close()
      void this.launch()
    }
    listen<string>('disconnected', (reason) => this.lost(reason))
  }
  get remote() {
    return this.endpoint?.host
  }
  private get connected() {
    return this.attached || (!!this.bridge && !this.connecting)
  }
  get offline() {
    return !!this.endpoint && !this.connected
  }

  async init() {
    this.button.disabled = true
    const endpoint = await connectionInfo()
    this.button.disabled = false
    if (!endpoint) {
      const menu = this.button.onclick
      this.button.onclick = (event) => {
        if (this.recent.machines.length && menu) menu.call(this.button, event)
        else this.dialogOpen()
      }
      return false
    }
    this.endpoint = endpoint
    this.recent.setHost(endpoint.host)
    void this.recent.refresh()
    byId('welcome').classList.add('remote-home')
    byId('ssh-start').hidden = false
    byId('ssh-name').textContent = byId('ssh-panel-host').textContent = endpoint.host
    byId('rail-ssh').hidden = false
    byId('remote-open').hidden = false
    byId('remote-local').hidden = false
    byId('endpoint-name').textContent = 'SSH: ' + endpoint.host
    this.button.title = endpoint.host
    byId('quick-ssh').hidden = true
    byId('empty-folder').querySelector('p')!.textContent = 'Open a remote folder to browse its files.'
    byId('root-name').textContent = endpoint.host
    byId('workspace-name').textContent = 'SSH · ' + endpoint.host
    byId('workspace-path').textContent = label(endpoint.path)
    byId('quick').title = endpoint.host
    if (endpoint.path) void this.connect('startup')
    else void this.home()
    return true
  }
  dialogOpen() {
    if (this.endpoint || this.dialog.open || byId<HTMLDialogElement>('dialog').open) return
    void this.recent.refresh()
    this.dialog.showModal()
    byId<HTMLInputElement>('ssh-host').select()
  }
  private async launch() {
    const host = byId<HTMLInputElement>('ssh-host').value.trim()
    const path = byId<HTMLInputElement>('ssh-path').value
    const install = byId<HTMLInputElement>('ssh-install').checked
    if (host) await this.launchHost({ host, path }, install)
  }
  async launchHost(endpoint: Endpoint, install = false) {
    if (this.endpoint) return
    try {
      if (await switchWindow(endpoint, install)) await win.destroy()
    } catch (e) {
      report(e)
    }
  }

  private foreground(active: boolean) {
    this.background = !active
    if (!active) {
      this.resumeHome = !this.established && !!this.bridge
      clearTimeout(this.timer)
      this.timer = 0
    } else if (this.established && !this.manual && !this.attached && !this.connecting) {
      // A background resume may only use our existing ticket. Explicit
      // Reconnect remains the only way to reclaim a session that moved.
      void this.connect('reconnect')
    } else if (this.resumeHome && !this.bridge && !this.established) {
      this.resumeHome = false
      void this.home()
    }
  }

  private retryNow() {
    if (!this.established && !this.endpoint?.path) void this.home()
    else void this.connect(this.established ? 'reclaim' : 'startup')
  }

  // The user chose this exact session from another window's session list.
  selectExisting(session: number) {
    if (this.current?.session === session && !this.attached) this.retryNow()
  }

  private selectSession(s: SSHSession) {
    if (s.current || !this.connected || this.connecting || this.closing) return
    if (this.established && !ipad) return void win.createSSH(s.key).catch(report)
    const path = s.only ? remoteJoin(s.root, s.only) : s.root
    void this.change({ path, file: !!s.only, session: s.key })
  }

  private async home() {
    if (!this.remote || this.background || this.connecting || this.closing || this.bridge) return
    this.connecting = true
    const id = this.picker.reserve()
    this.bridge = id
    this.status()
    const failed = (reason: string) => {
      if (this.bridge !== id || this.closing) return
      this.bridge = undefined
      this.connecting = false
      this.picker.disconnected(id)
      this.sessions.hide()
      void this.picker.close(id)
      this.status(reason)
      if (this.resumeHome && !this.background) this.foreground(true)
    }
    try {
      const path = await connectHost(id, failed)
      if (this.bridge !== id || this.closing) return
      this.connecting = false
      byId('workspace-path').textContent = label(path)
      this.status()
      this.sessions.home(id)
    } catch (error) {
      failed(String(error))
    }
  }

  async browse() {
    if (!this.endpoint || this.connecting || this.closing || document.querySelector('dialog[open]')) return
    await this.recent.refresh()
    if (this.connecting || document.querySelector('dialog[open]') || this.closing) return
    const start = this.current?.root ?? '~'
    if (!this.established && !this.endpoint.path && !this.bridge) return this.home()
    const choice = await this.picker.show(
      this.endpoint.host,
      start,
      this.recent.forHost(this.endpoint.host),
      this.bridge,
    )
    if (choice) await this.change(choice)
  }

  async change(choice: Selection) {
    const { focus } = choice
    let picker = choice.picker
    try {
      if (!this.endpoint || this.connecting || this.closing) return
      if (this.current && !choice.session) {
        const { root, only } = this.current
        const prefix = root.replace(/\/$/, '') + '/'
        if (
          this.attached &&
          choice.file &&
          choice.path.startsWith(prefix) &&
          (!only || choice.path === prefix + only)
        ) {
          this.openFile(choice.path.slice(prefix.length))
          return
        }
        if (!choice.file && !only && choice.path === root && (!focus || this.attached)) {
          if (focus) this.openFile(focus)
          return
        }
      }
      picker ??= this.bridge
      this.bridge = undefined
      await this.connect('choose', { ...choice, picker })
    } finally {
      if (picker && picker !== this.bridge) void this.picker.close(picker)
    }
  }

  private get retention() {
    return this.current?.retention ?? 28800
  }
  private async setRetention(retention: number) {
    const ws = this.current
    if (!ws || !this.attached || this.changingRetention || retention === this.retention) return
    this.changingRetention = true
    try {
      const seconds = await rpc<number>('setRetention', { retention })
      if (this.current !== ws || !this.attached) return
      ws.retention = seconds
      this.status()
      report('This session will be kept for ' + durations.get(seconds) + ' after disconnection.')
    } catch (e) {
      if (this.current === ws && this.attached)
        report(
          /unknown operation|Unsupported session retention/.test(String(e))
            ? 'Update faird and start a new session to change retention.'
            : e,
        )
    } finally {
      this.changingRetention = false
      this.controls()
    }
  }

  private async updateService() {
    const ws = this.current
    if (!ws || !this.attached || this.updating || this.closing) return
    this.updating = true
    this.controls()
    report('Checking the remote service on ' + this.remote + '…')
    try {
      const changed = await rpc<boolean>('updateRemoteService')
      if (ws !== this.current) return
      this.dismissNotice()
      const version = ws.clientVersion ? ' ' + ws.clientVersion : ''
      if (changed)
        report(
          'Remote service updated' +
            (version ? ' to' + version : '') +
            '. New sessions use this build. Running terminals are unchanged.',
        )
      else if (ws.serverVersion !== ws.clientVersion)
        report('Remote service' + version + ' is already installed. Start a new session to use it.')
      else report('Remote service' + version + ' is already up to date.')
    } catch (e) {
      if (ws === this.current) report(e)
    } finally {
      this.updating = false
      this.controls()
    }
  }

  endpointMenu(): Item[] {
    const items = this.menu('endpoint')
    if (!this.endpoint && this.recent.machines.length) {
      items.push(null, ['Recent Machines', () => {}, '', false])
      for (const host of this.recent.machines.slice(0, 8))
        items.push([host, () => this.launchHost({ host, path: '' })])
    }
    return items
  }

  menu(source: 'endpoint' | 'palette' | 'file' = 'file'): Item[] {
    if (!this.endpoint) return [['Connect to SSH Host…', () => this.dialogOpen()]]
    const items: Item[] = []
    if (this.attached) items.push(['Disconnect & Keep Session', () => this.detach()])
    if (this.connected) items.push(['Open Remote Folder or File…', () => this.browse()])
    else items.push(['Reconnect', () => this.retryNow(), '', !this.connecting])
    if (source !== 'file')
      items.push(['Active Sessions…', () => this.sessions.show(this.remote!), '', this.connected])
    if (!ipad && source === 'endpoint')
      items.push(['Open Another Window in SSH', () => win.createSSH().catch(report)])
    if (this.timer) items.push(['Stop Retrying', () => this.pause()])
    if (this.established && !this.attached)
      items.push(['Start New Session…', () => this.fresh(), '', !this.connecting])
    if (source !== 'file' && this.current) {
      items.push(null)
      for (const [seconds, text] of durations)
        items.push([
          'Keep for ' + text,
          () => this.setRetention(seconds),
          '',
          this.attached && !this.changingRetention,
          seconds === this.retention,
        ])
      items.push(null)
    }
    if (this.attached)
      items.push([
        this.updating ? 'Updating Remote Service…' : 'Update Remote Service Now',
        () => this.updateService(),
        '',
        !this.updating,
      ])
    items.push([ipad ? 'Change SSH Host…' : 'Close Remote Connection', () => this.local()])
    return items
  }
  private dismissNotice() {
    clearTimeout(this.noteTimer)
    byId('version-note').hidden = true
  }
  private showVersions(ws: Workspace) {
    this.dismissNotice()
    if (!ws.serverVersion || !ws.clientVersion) return
    this.builds = 'Client ' + ws.clientVersion + ' · Server ' + ws.serverVersion
    if (ws.resumed || !ws.serverNewer) return
    byId('version-detail').textContent = this.builds
    byId('version-note').hidden = false
    this.noteTimer = window.setTimeout(() => this.dismissNotice(), 10000)
  }
  private controls() {
    const keep = byId<HTMLSelectElement>('ssh-keep')
    keep.value = String(this.retention)
    keep.disabled = !this.attached || this.changingRetention
    const link = byId<HTMLButtonElement>('ssh-link')
    link.textContent = this.attached ? 'Disconnect' : 'Reconnect'
    link.title = this.attached ? 'Disconnect & Keep Session' : 'Reconnect'
    link.disabled = !this.attached && this.connecting
    const update = byId<HTMLButtonElement>('ssh-update')
    update.textContent = this.updating ? 'Updating…' : 'Update Service'
    update.disabled = !this.attached || this.updating
  }
  private status(message = '') {
    const host = this.remote!
    const state = this.connected ? 'connected' : this.connecting ? 'connecting' : 'offline'
    this.button.dataset.state = byId('ssh-panel').dataset.state = state
    byId('ssh-panel-state').textContent = state[0].toUpperCase() + state.slice(1)
    this.controls()
    const title = host + ' · ' + (this.connected ? 'Remote connection options' : 'SSH ' + state)
    const keep = this.current ? '\nKeep for ' + durations.get(this.retention) + ' after disconnect' : ''
    this.button.title = title + keep + (this.builds ? '\n' + this.builds : '')
    this.button.setAttribute('aria-label', title)
    byId('connection').hidden = this.connected || (this.connecting && !this.established)
    byId('ssh-state').textContent = this.connected
      ? 'Connected to'
      : this.connecting
        ? 'Connecting to'
        : 'Disconnected from'
    byId('ssh-start').dataset.state = state
    if (!this.established) void win.setTitle(byId('ssh-state').textContent + ' ' + host + ' — FairEdit')
    byId<HTMLButtonElement>('remote-open').disabled = this.connecting && !this.attached
    byId('remote-local').hidden = this.established || state === 'offline'
    byId('link-message').textContent = byId('link-message').title = label(message)
    byId('retry-ssh').hidden = this.connecting
    byId('cancel-retry').hidden = !this.timer
  }

  private async connect(mode: 'startup' | 'choose' | 'fresh' | 'reclaim' | 'reconnect', choice?: Selection) {
    if (!this.remote || this.background || (this.attached && !choice) || this.connecting || this.closing)
      return
    const replacing = this.established && !!choice
    this.connecting = true
    this.sessions.hide()
    if (!replacing) {
      clearTimeout(this.timer)
      this.timer = 0
      this.manual = mode === 'reclaim'
      this.status(
        (this.established && mode !== 'fresh' ? 'Reconnecting to ' : 'Connecting to ') + this.remote + '…',
      )
    }
    try {
      const ws = await selectWorkspace(mode, { choice }, this.leave)
      if (!ws || 'focused' in ws) {
        if (ws && !this.established) await win.destroy()
        return
      }
      if (!('session' in ws) || !ws.remote) throw new Error('SSH session unavailable.')
      clearTimeout(this.timer)
      this.timer = 0
      this.manual = false
      this.attached = true
      this.attempts = 0
      const restoring = this.established && !choice
      const focus = choice ? choice.focus : !this.established ? this.endpoint?.focus : undefined
      this.current = ws
      this.established = true
      this.showVersions(ws)
      this.status()
      this.opened(ws, restoring)
      if (focus && !ws.only) this.openFile(focus)
    } catch (e) {
      this.connecting = false
      if (choice?.session && !this.established) {
        report(e)
        await this.home()
      } else if (this.attached || replacing) report(e)
      else this.retry(String(e))
    } finally {
      this.connecting = false
    }
  }

  private retry(reason: string) {
    if (this.closing) return
    if (reason === 'Session moved to another device.') {
      clearTimeout(this.timer)
      this.timer = 0
      this.manual = true
      this.status(reason + ' Reconnect to switch back.')
      return
    }
    const delay = Math.min(30, 2 ** Math.min(5, this.attempts++))
    if (
      !this.manual &&
      !this.background &&
      !reason.startsWith('SSH host key') &&
      !reason.startsWith('SSH login refused') &&
      !reason.startsWith('SSH reports Windows') &&
      !reason.startsWith('Detected ') &&
      !reason.includes('expired') &&
      !reason.includes('Invalid remote') &&
      performance.now() + delay * 1000 < this.deadline
    ) {
      // A picker decision may still be pending when the retry comes due.
      // Cancelling it or focusing another window keeps this session's retry.
      const attempt = () => {
        if (this.connecting) this.timer = window.setTimeout(attempt, 1000)
        else void this.connect('reconnect')
      }
      this.timer = window.setTimeout(attempt, delay * 1000)
      reason += ' · Retrying in ' + delay + 's'
    }
    this.status(reason)
  }
  private lost(reason: string) {
    if (!this.attached || this.closing) return
    this.attached = false
    this.sessions.hide()
    this.dismissNotice()
    this.suspend()
    this.deadline = performance.now() + this.retention * 1000
    if (this.manual) this.pause()
    else this.retry(reason)
  }
  private pause() {
    this.manual = true
    clearTimeout(this.timer)
    this.timer = 0
    this.status('Disconnected · Session kept for ' + durations.get(this.retention) + ' after disconnect.')
  }
  private async detach() {
    if (!this.attached) return
    this.manual = true
    try {
      await rpc('detach')
    } catch (e) {
      report(e)
    }
    this.lost('Disconnected')
  }
  private async fresh() {
    const ok = await promptUser(
      'Start a new session?',
      'Existing terminals cannot be recovered in a new session. Open editors and unsaved text will be kept.',
      'Start new session',
    )
    if (ok !== null) await this.connect('fresh')
  }
  private async local() {
    if (!this.endpoint || this.closing || !(await this.leave())) return
    try {
      if (ipad) {
        this.closing = true
        document.body.inert = true
        clearTimeout(this.timer)
        if (this.attached) {
          await Promise.race([rpc('detach').catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
        }
        return await win.destroy()
      }
      await switchWindow()
      await this.end()
      await win.destroy()
    } catch (e) {
      this.closing = false
      if (ipad) document.body.inert = false
      report(e)
    }
  }
  async end() {
    this.closing = true
    clearTimeout(this.timer)
    if (this.bridge) void this.picker.close(this.bridge)
    if (this.attached) {
      await Promise.race([rpc('endSession').catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
    }
  }
}
