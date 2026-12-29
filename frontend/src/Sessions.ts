import { nameOf, sshSessions, type SSHSession } from './client'
import { action, byId, element, label } from './dom'
import { icon } from './icons'
import { remoteJoin } from './Recent'

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h'
  if (hours) return hours + 'h ' + (minutes % 60) + 'm'
  return (minutes ? minutes + 'm ' : '') + (seconds % 60) + 's'
}

// The host page and the SSH menu share a single bounded snapshot. Count
// down locally so a detached session never receives a keepalive from us.
export class Sessions {
  private panel = byId('active-sessions')
  private dialog = byId<HTMLDialogElement>('sessions-dialog')
  private list = byId('sessions-list')
  private status = byId('sessions-status')
  private refresh = byId<HTMLButtonElement>('sessions-refresh')
  private revision = 0
  private timer = 0
  private picker?: number

  constructor(private select: (session: SSHSession) => void) {
    this.refresh.onclick = () => this.load()
    action('sessions-close', () => this.dialog.close())
    this.dialog.onclose = () => {
      if (this.dialog.open) return
      byId('sessions-home').append(this.panel)
      if (!this.picker) this.hide()
    }
  }

  home(picker: number) {
    this.picker = picker
    this.panel.hidden = false
    void this.load()
  }
  show(host: string) {
    if (document.querySelector('dialog[open]')) return
    byId('sessions-host').textContent = host
    this.dialog.append(this.panel)
    this.panel.hidden = false
    this.dialog.showModal()
    void this.load()
  }
  hide() {
    this.revision++
    this.picker = undefined
    clearInterval(this.timer)
    this.panel.hidden = true
    this.list.replaceChildren()
    if (this.dialog.open) this.dialog.close()
  }
  private async load() {
    const rev = ++this.revision
    clearInterval(this.timer)
    this.list.replaceChildren()
    this.refresh.disabled = true
    this.status.textContent = 'Checking sessions…'
    try {
      const { sessions, partial } = await sshSessions(this.picker)
      if (rev !== this.revision) return
      const start = Date.now()
      const clocks: (() => void)[] = []
      for (const session of sessions) {
        const path = session.only ? remoteJoin(session.root, session.only) : session.root
        const row = element('button', 'session-row')
        const detail = element('span', 'recent-detail')
        const title = element('span', 'session-name', label(nameOf(path) || path))
        const n = session.terminals
        if (n) title.append(element('small', '', n + (n === 1 ? ' terminal' : ' terminals')))
        detail.append(title, element('span', 'recent-path', label(path)))
        const state = element(
          'span',
          'session-state',
          session.remaining ? 'Detached' : session.current ? 'This window' : 'Connected',
        )
        row.disabled = session.current
        row.dataset.state = session.remaining ? 'detached' : 'connected'
        row.title = (session.current ? '' : 'Switch to ') + label(path)
        row.append(icon(session.only ? 'file' : 'folder', 17), detail, state)
        if (session.remaining) {
          const left = element('small')
          state.append(left)
          clocks.push(() => {
            const seconds = session.remaining - Math.max(0, Math.floor((Date.now() - start) / 1000))
            left.textContent = seconds > 0 ? 'Expires in ' + duration(seconds) : 'Expired'
            row.disabled = seconds <= 0
          })
        }
        row.onclick = () => {
          this.dialog.close()
          this.select(session)
        }
        this.list.append(row)
      }
      this.status.textContent = partial
        ? 'Partial list. Refresh to check again.'
        : sessions.length
          ? ''
          : 'No active sessions'
      if (clocks.length) {
        const tick = () => clocks.forEach((update) => update())
        tick()
        this.timer = window.setInterval(tick, 1000)
      }
    } catch (e) {
      if (rev === this.revision) this.status.textContent = label(String(e))
    } finally {
      if (rev === this.revision) this.refresh.disabled = false
    }
  }
}
