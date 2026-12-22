import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  connectionInfo,
  Endpoint,
  listen,
  rpc,
  selectWorkspace,
  Selection,
  switchWindow,
  Workspace,
} from './client'
import { action, byId, label, promptUser, report } from './dom'
import type { Item } from './Menu'
import { RemotePicker, type Choice } from './RemotePicker'
import type { Recents } from './Recent'

const win = getCurrentWindow()
const durations = new Map([
  [1800, '30 minutes'],
  [28800, '8 hours'],
  [86400, '1 day'],
  [604800, '7 days'],
])

// The WebView knows the selected host and path, never a resume ticket.
export class Connection {
  private picker = new RemotePicker()
  private current?: Workspace
  private dialog = byId<HTMLDialogElement>('ssh-dialog')
  private button = byId<HTMLButtonElement>('endpoint')
  private endpoint?: Endpoint
  private attached = false
  private connecting = false
  private manual = false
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
    action('dismiss-version', () => this.dismissNotice())
    action('ssh-cancel', () => this.dialog.close())
    action('retry-ssh', () => this.retryNow())
    action('cancel-retry', () => this.pause())
    action('back-local', () => this.local())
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
  get offline() {
    return !!this.endpoint && !this.attached
  }

  async init() {
    this.button.disabled = true
    const endpoint = await connectionInfo()
    this.button.disabled = false
    if (!endpoint) {
      this.button.removeAttribute('aria-haspopup')
      this.button.removeAttribute('aria-expanded')
      this.button.onclick = () => this.dialogOpen()
      return false
    }
    this.endpoint = endpoint
    byId('endpoint-name').textContent = 'SSH: ' + endpoint.host
    this.button.title = endpoint.host
    byId('quick-ssh').hidden = true
    byId('empty-folder').hidden = true
    byId('root-name').textContent = 'SSH'
    byId('welcome-label').textContent = 'SSH · ' + endpoint.host
    byId('workspace-name').textContent = 'SSH · ' + endpoint.host
    byId('workspace-path').textContent = label(endpoint.path)
    byId('quick').title = endpoint.host
    void win.setTitle('SSH · ' + endpoint.host + ' — FairEdit')
    if (endpoint.path) void this.connect()
    else void this.browse()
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
    if (this.endpoint || !(await this.leave())) return
    try {
      await switchWindow(endpoint, install)
      await win.destroy()
    } catch (e) {
      report(e)
    }
  }

  private retryNow() {
    if (!this.established && !this.endpoint?.path) void this.browse()
    else void this.connect()
  }

  async browse() {
    if (!this.endpoint || this.connecting || this.closing || document.querySelector('dialog[open]')) return
    await this.recent.refresh()
    if (document.querySelector('dialog[open]') || this.closing) return
    const start = this.current?.root ?? '~'
    const choice = await this.picker.show(this.endpoint.host, start, this.recent.forHost(this.endpoint.host))
    if (!choice) {
      if (!this.established) this.status('No folder selected. Browse the remote host or return to local.')
      return
    }
    await this.change(choice)
  }

  async change(choice: Choice) {
    const { focus } = choice
    try {
      if (!this.endpoint || this.connecting || this.closing) return
      if (this.attached && this.current) {
        const { root, only } = this.current
        const prefix = root.replace(/\/$/, '') + '/'
        if (choice.file && choice.path.startsWith(prefix) && (!only || choice.path === prefix + only)) {
          this.openFile(choice.path.slice(prefix.length))
          return
        }
        if (!choice.file && !only && choice.path === root) {
          if (focus) this.openFile(focus)
          return
        }
      }
      if (this.established && !(await this.leave())) return
      await this.connect(false, { path: choice.path, picker: choice.picker, file: choice.file }, focus)
    } finally {
      if (choice.picker) void this.picker.close(choice.picker)
    }
  }

  private get retention() {
    return this.current?.retention ?? 1800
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
          String(e).includes('unknown operation')
            ? 'Update faird and start a new session to change retention.'
            : e,
        )
    } finally {
      this.changingRetention = false
    }
  }

  private async updateService() {
    const ws = this.current
    if (!ws || !this.attached || this.updating || this.closing) return
    this.updating = true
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
    }
  }

  menu(withRetention = false): Item[] {
    if (!this.endpoint) return [['Connect to SSH Host…', () => this.dialogOpen()]]
    const items: Item[] = this.attached
      ? [
          ['Disconnect & Keep Session', () => this.detach()],
          ['Open Remote Folder or File…', () => this.browse()],
        ]
      : [['Reconnect', () => this.retryNow(), '', !this.connecting]]
    if (this.timer) items.push(['Stop Retrying', () => this.pause()])
    if (this.established && !this.attached)
      items.push(['Start New Session…', () => this.fresh(), '', !this.connecting])
    if (withRetention && this.current) {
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
    items.push(['Close Remote Connection', () => this.local()])
    return items
  }
  private dismissNotice() {
    clearTimeout(this.noteTimer)
    byId('version-note').hidden = true
  }
  private showVersions(ws: Workspace) {
    if (!ws.serverVersion || !ws.clientVersion) return
    this.builds = 'Client ' + ws.clientVersion + ' · Server ' + ws.serverVersion
    if (ws.resumed || !ws.clientNotice) return
    this.dismissNotice()
    byId('version-message').textContent =
      ws.clientNotice === 'upgrade'
        ? 'The server is newer. Upgrade your FairEdit client.'
        : 'Check for FairEdit client updates'
    byId('version-detail').textContent = this.builds
    byId('version-note').hidden = false
    this.noteTimer = window.setTimeout(() => this.dismissNotice(), 10000)
  }
  private status(message = '') {
    const host = this.remote!
    const state = this.attached ? 'connected' : this.connecting ? 'connecting' : 'offline'
    this.button.dataset.state = state
    const title = host + ' · ' + (this.attached ? 'Remote connection options' : 'SSH ' + state)
    const keep = this.current ? '\nKeep for ' + durations.get(this.retention) + ' after disconnect' : ''
    this.button.title = title + keep + (this.builds ? '\n' + this.builds : '')
    this.button.setAttribute('aria-label', title)
    byId('connection').hidden = this.attached
    byId('link-message').textContent = byId('link-message').title = label(message)
    byId('retry-ssh').hidden = this.connecting
    byId('retry-ssh').textContent = !this.established && !this.endpoint?.path ? 'Browse…' : 'Reconnect'
    byId('cancel-retry').hidden = !this.timer
  }

  private async connect(fresh = false, choice?: Selection, focus?: string) {
    if (!this.remote || (this.attached && !choice) || this.connecting || this.closing) return
    clearTimeout(this.timer)
    this.timer = 0
    this.connecting = true
    this.manual = false
    this.status((this.established && !fresh ? 'Reconnecting to ' : 'Connecting to ') + this.remote + '…')
    try {
      const mode = choice ? 'choose' : fresh ? 'fresh' : this.established ? 'reconnect' : 'startup'
      const ws = await selectWorkspace(mode, { choice })
      if (!ws || !('session' in ws) || !ws.remote) throw new Error('SSH session unavailable.')
      this.attached = true
      this.attempts = 0
      const restoring = this.established && !choice
      if (!this.established && !choice) focus = this.endpoint?.focus
      this.current = ws
      this.established = true
      this.showVersions(ws)
      this.status()
      this.opened(ws, restoring)
      if (focus && !ws.only) this.openFile(focus)
    } catch (e) {
      this.connecting = false
      if (this.attached) report(e)
      else this.retry(String(e))
    } finally {
      this.connecting = false
    }
  }

  private retry(reason: string) {
    if (this.closing) return
    const delay = Math.min(30, 2 ** Math.min(5, this.attempts++))
    if (
      !this.manual &&
      !reason.startsWith('SSH reports Windows') &&
      !reason.startsWith('Detected ') &&
      !reason.includes('expired') &&
      !reason.includes('Invalid remote') &&
      performance.now() + delay * 1000 < this.deadline
    ) {
      this.timer = window.setTimeout(() => this.connect(), delay * 1000)
      reason += ' · Retrying in ' + delay + 's'
    }
    this.status(reason)
  }
  private lost(reason: string) {
    if (!this.attached || this.closing) return
    this.attached = false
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
    if (ok !== null) await this.connect(true)
  }
  private async local() {
    if (!this.endpoint || this.closing || !(await this.leave())) return
    try {
      await switchWindow()
      await this.end()
      await win.destroy()
    } catch (e) {
      report(e)
    }
  }
  async end() {
    this.closing = true
    clearTimeout(this.timer)
    if (this.attached) {
      await Promise.race([rpc('endSession').catch(() => {}), new Promise((r) => setTimeout(r, 1500))])
    }
  }
}
