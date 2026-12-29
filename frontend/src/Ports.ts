import { ipad } from './ipad'
import { changePorts, type Port, type PortMode, type PortRequest, rpc } from './client'
import { copyText } from './clipboard'
import { action, byId, element, report } from './dom'
import { icon } from './icons'
import type { Item } from './Menu'

type Listener = { port: number; address: string; own: boolean }
type Listeners = { ports: Listener[]; partial: boolean }

const from = byId<HTMLInputElement>('port-from')
const to = byId<HTMLInputElement>('port-to')
const reachable = (address: string) => /^(127\.|0\.0\.0\.0$|::1?$)/.test(address)

function button(name: string, title: string, run: () => void) {
  const node = element('button')
  node.title = title
  node.setAttribute('aria-label', title)
  node.append(icon(name))
  node.onclick = run
  return node
}

// Native code owns each connection and its route. This view shows the list and
// asks for changes. It asks the host for listening ports only when the panel
// opens or the user refreshes it.
export class PortsView {
  private host = ''
  private enabled = false
  private busy = false
  private mode: PortMode = 'L'
  private ports: Port[] = []
  private found?: Listener[]
  private summary = ''
  private epoch = 0

  constructor() {
    action('port-add', () => this.edit(byId('port-form').hidden))
    action('port-l', () => this.direction('L'))
    action('port-r', () => this.direction('R'))
    action('ports-refresh', () => this.refresh())
    byId<HTMLFormElement>('port-form').onsubmit = (event) => {
      event.preventDefault()
      const service = from.valueAsNumber
      const other = to.value ? to.valueAsNumber : undefined
      if (this.mode === 'L') void this.open('L', service, other)
      else void this.open('R', other ?? service, service)
    }
  }

  private get visible() {
    return byId('ssh-panel').clientHeight > 0
  }

  // A lost connection closes every port. Restore them with the workspace.
  async attach(host: string | undefined, folder: boolean) {
    this.host = host ?? ''
    this.enabled = !!host && folder
    this.epoch++
    this.found = undefined
    this.direction(this.mode)
    if (this.visible) void this.refresh()
    if (this.ports.length) await this.change({ action: this.enabled ? 'resume' : 'pause' })
  }

  suspend() {
    this.enabled = false
    this.epoch++
    this.summary = 'Reconnect to list ports.'
    this.draw()
    if (this.ports.length) void this.change({ action: 'pause' })
  }

  update(ports: Port[]) {
    this.ports = ports
    this.draw()
  }

  commands(show: () => void): Item[] {
    if (!this.host) return []
    if (ipad) return [['Show SSH Panel', show]]
    const add = () => {
      show()
      this.edit(true)
    }
    return [
      ['Show SSH Panel', show],
      ['Forward a Port…', add, '', this.enabled],
    ]
  }

  private edit(show: boolean) {
    byId('port-form').hidden = !show
    byId('port-add').setAttribute('aria-expanded', String(show))
    if (!show) return
    this.direction('L')
    from.focus()
  }

  private direction(mode: PortMode) {
    this.mode = mode
    const shared = mode === 'R'
    for (const [id, on] of [
      ['port-l', !shared],
      ['port-r', shared],
    ] as const) {
      byId(id).classList.toggle('on', on)
      byId(id).setAttribute('aria-pressed', String(on))
    }
    const names = ['Port on ' + this.host, 'Port on this computer']
    if (shared) names.reverse()
    byId('port-from-label').textContent = names[0]
    byId('port-to-label').textContent = names[1]
    byId('port-hint').textContent = shared
      ? 'Anyone signed in to ' +
        this.host +
        ' can use this service at 127.0.0.1. FairEdit asks you before it opens.'
      : 'Programs on this computer can use the service at 127.0.0.1.'
    this.draw()
  }

  private async change(request: PortRequest) {
    try {
      this.update(await changePorts(request))
      return true
    } catch (error) {
      report(error)
      return false
    }
  }

  private async open(mode: PortMode, host: number, local?: number) {
    if (this.busy) return
    this.busy = true
    this.draw()
    const count = this.ports.length
    const done = await this.change({ action: 'open', mode, host, local })
    this.busy = false
    // Cancelling the native question leaves the form ready to try again.
    if (done && this.ports.length > count) {
      from.value = to.value = ''
      this.edit(false)
    }
    this.draw()
  }

  async refresh() {
    if (!this.enabled) return
    const epoch = ++this.epoch
    this.summary = 'Checking ' + this.host + '…'
    this.draw()
    try {
      const { ports, partial } = await rpc<Listeners>('ports')
      if (epoch !== this.epoch) return
      const unique = new Map<number, Listener>()
      for (const item of ports)
        if (reachable(item.address) && !unique.has(item.port)) unique.set(item.port, item)
      this.found = [...unique.values()]
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      this.summary = (partial ? 'Partial list · ' : '') + 'Checked at ' + time
    } catch (error) {
      if (epoch !== this.epoch) return
      this.found = undefined
      this.summary = String(error).includes('unknown operation')
        ? 'Update the remote service and start a new session to list its ports.'
        : String(error)
    }
    this.draw()
  }

  private draw() {
    const idle = this.enabled && !this.busy
    byId<HTMLButtonElement>('port-add').disabled = !this.enabled
    byId<HTMLButtonElement>('ports-refresh').disabled = !this.enabled
    const submit = byId<HTMLButtonElement>('port-submit')
    submit.disabled = !idle
    submit.textContent = this.busy ? 'Connecting…' : this.mode === 'L' ? 'Forward Port' : 'Share Port…'
    const empty = element('p', 'summary', 'No forwarded ports.')
    byId('port-list').replaceChildren(...(this.ports.length ? this.ports.map((p) => this.row(p)) : [empty]))

    // Our own connections already use these ports on the host.
    const used = new Set(this.ports.map((p) => p.host))
    const free = this.found?.filter((item) => !used.has(item.port))
    byId('ports-summary').textContent =
      (free && !free.length ? 'No other listening ports. ' : '') + this.summary
    byId('ports-found').replaceChildren(
      ...(free ?? []).map((item) => {
        if (ipad) {
          const node = element('div', 'hit port-found', String(item.port))
          if (!item.own) node.append(element('span', 'entry-kind', 'Other user'))
          return node
        }
        const node = element('button', 'hit port-found')
        node.disabled = !idle
        node.title = 'Forward port ' + item.port + ' to this computer'
        node.append(element('span', '', String(item.port)))
        if (!item.own) node.append(element('span', 'entry-kind', 'Other user'))
        node.append(element('code', '', 'Forward'))
        node.onclick = () => this.open('L', item.port)
        return node
      }),
    )
  }

  private row(port: Port) {
    const shared = port.mode === 'R'
    const service = shared ? port.local : port.host
    const address = '127.0.0.1:' + (shared ? port.host : port.local)
    const node = element('div', 'port-row')
    node.dataset.mode = port.mode
    node.dataset.state = port.open ? 'open' : port.note ? 'failed' : 'waiting'
    node.title = shared
      ? 'Port ' + service + ' on this computer is available to ' + this.host + ' at ' + address
      : 'Port ' + service + ' on ' + this.host + ' is available here at ' + address
    const visit = port.open && !shared
    const route = element(visit ? 'button' : 'span', 'port-route', service + ' → ' + address)
    if (visit) {
      route.title = 'Open http://' + address + ' in the browser'
      route.onclick = () => this.change({ action: 'visit', id: port.id })
    }
    const tools = element('div', 'tools')
    if (port.open) tools.append(button('copy', 'Copy Address', () => copyText(address)))
    else if (port.note && this.enabled)
      tools.append(button('refresh', 'Try Again', () => this.change({ action: 'resume' })))
    tools.append(button('x', 'Close Port ' + service, () => this.change({ action: 'close', id: port.id })))
    node.append(element('b', 'port-mode', port.mode), route, tools)
    const note =
      port.note || (port.open ? '' : this.enabled ? 'Connecting…' : 'Waiting for the SSH connection')
    if (note) node.append(element('p', 'port-note', note))
    return node
  }
}
