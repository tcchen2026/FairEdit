import { forgetRecent, nameOf, Recent, recentEntries } from './client'
import { action, byId, element, label, promptUser, report } from './dom'
import { fileIcon, icon } from './icons'

export const remoteJoin = (root: string, file: string) => root.replace(/\/$/, '') + '/' + file

export function fullPath(item: Pick<Recent, 'root' | 'host' | 'file'>) {
  if (!item.file) return item.root
  if (item.host || item.root.startsWith('/')) return remoteJoin(item.root, item.file)
  return item.root.replace(/\\$/, '') + '\\' + item.file.replaceAll('/', '\\')
}

export function remoteChoice(item: Recent) {
  const path = item.single && item.file ? remoteJoin(item.root, item.file) : item.root
  const focus = !item.single && item.file ? item.file : undefined
  return { path, file: item.single, focus }
}

export class Recents {
  private entries: Recent[] = []
  private scope?: string
  machines: string[] = []

  setHost(host: string) {
    this.scope = host
    this.machines = []
    this.entries = this.forHost(host)
    this.renderStart()
  }

  private dialog = byId<HTMLDialogElement>('recent-dialog')
  private filter = byId<HTMLInputElement>('recent-filter')
  private host = byId<HTMLInputElement>('ssh-host')
  private revision = 0

  constructor(private open: (item: Recent) => void) {
    action('close-recent', () => this.dialog.close())
    action('clear-recent', () => this.clear())
    this.filter.oninput = () => this.renderDialog()
    this.filter.onkeydown = (e) => {
      if (e.isComposing) return
      const first = byId('recent-items').querySelector<HTMLButtonElement>('.recent-open')
      if (e.key === 'Enter' && first) {
        e.preventDefault()
        first.click()
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        first?.focus()
      }
    }
    byId('recent-items').onkeydown = (e) => {
      if (!(e.target instanceof HTMLButtonElement) || !e.target.classList.contains('recent-open')) return
      const rows = Array.from(byId('recent-items').querySelectorAll<HTMLButtonElement>('.recent-open'))
      const i = rows.indexOf(e.target)
      if (e.key === 'ArrowUp') (rows[i - 1] || this.filter).focus()
      else if (e.key === 'ArrowDown') rows[i + 1]?.focus()
      else if (e.key === 'Home') rows[0]?.focus()
      else if (e.key === 'End') rows.at(-1)?.focus()
      else return
      e.preventDefault()
    }
    this.host.oninput = () => this.suggestions()
  }

  async refresh() {
    const id = ++this.revision
    try {
      const { entries, machines } = await recentEntries()
      if (id !== this.revision) return
      this.machines = this.scope ? [] : machines
      this.entries = this.scope ? entries.filter((entry) => entry.host === this.scope) : entries
      this.renderStart()
      this.suggestions()
      if (this.dialog.open) this.renderDialog()
    } catch (e) {
      report(e)
    }
  }

  async show() {
    if (document.querySelector('dialog[open]')) return
    this.filter.value = ''
    this.renderDialog()
    this.dialog.showModal()
    this.filter.focus()
    await this.refresh()
  }

  private row(item: Recent, accept: (item: Recent) => void, removable = false) {
    const row = element('div', 'recent-row')
    const btn = element('button', 'recent-open')
    const path = fullPath(item)
    const name = item.file ? nameOf(item.file) : item.host ? nameOf(path) : path.split(/[\\/]/).at(-1) || path
    btn.title = label((item.host ? item.host + ' · ' : '') + path)
    const detail = element('span', 'recent-detail')
    detail.append(element('span', 'recent-name', label(name)), element('span', 'recent-path', label(path)))
    btn.append(item.file ? fileIcon(item.file) : icon('folder', 17), detail)
    if (item.host && !this.scope) {
      const host = element('span', 'host-badge')
      host.append(icon('remote', 12), document.createTextNode(item.host))
      btn.append(host)
    }
    btn.onclick = () => accept(item)
    row.append(btn)
    if (removable) {
      const remove = element('button', 'forget')
      remove.title = 'Remove from Recent'
      remove.setAttribute('aria-label', 'Remove ' + label(name) + ' from Recent')
      remove.append(icon('x', 14))
      remove.onclick = () => void this.erase(item)
      row.append(remove)
    }
    return row
  }

  private sections(view: HTMLElement, items: Recent[], limit?: number) {
    view.replaceChildren()
    for (const file of [false, true]) {
      const rows = items.filter((x) => !!x.file === file).slice(0, limit)
      if (!rows.length) continue
      const heading = element('div', 'recent-heading', file ? 'Recent files' : 'Recent folders')
      if (limit && !view.children.length) {
        const more = element('button', '', 'View all')
        more.onclick = () => void this.show()
        heading.append(more)
      }
      view.append(heading)
      for (const item of rows)
        view.append(
          this.row(
            item,
            (r) => {
              if (this.dialog.open) this.dialog.close()
              this.open(r)
            },
            true,
          ),
        )
    }
  }

  private renderStart() {
    const view = byId('recent-start')
    view.hidden = !this.scope && this.entries.length === 0
    view.closest('.welcome-inner')?.classList.toggle('with-recent', !view.hidden)
    this.sections(view, this.entries, 3)
    if (this.scope && !this.entries.length) {
      view.append(
        element('div', 'recent-heading', 'Recent'),
        element('p', 'remote-empty', 'No recent folders or files on this host.'),
      )
    }
  }
  private renderDialog() {
    const view = byId('recent-items')
    const query = this.filter.value.trim().toLowerCase()
    const matches = this.entries.filter((r) =>
      ((r.host || '') + ' ' + fullPath(r)).toLowerCase().includes(query),
    )
    const active = view.contains(document.activeElement) ? document.activeElement : null
    const index = active ? Array.from(view.querySelectorAll('.recent-open')).indexOf(active) : -1
    this.sections(view, matches)
    if (index >= 0) (view.querySelectorAll<HTMLButtonElement>('.recent-open')[index] || this.filter).focus()
    if (!matches.length)
      view.append(element('p', 'recent-none', query ? 'No matching items' : 'No recent files or folders'))
    byId<HTMLButtonElement>('clear-recent').disabled = !this.entries.length && !this.machines.length
  }
  private suggestions() {
    const view = byId('ssh-recent')
    const host = this.host.value.trim()
    const matches = this.entries.filter((e) => e.host && e.host === host && !e.file).slice(0, 3)
    const hosts = this.machines.filter(
      (name) => name !== host && name.toLowerCase().includes(host.toLowerCase()),
    )
    view.hidden = !matches.length && !hosts.length
    view.replaceChildren()
    if (matches.length) view.append(element('div', 'recent-heading', 'Recent folders'))
    for (const item of matches) {
      const row = this.row(item, (entry) => {
        const path = byId<HTMLInputElement>('ssh-path')
        path.value = entry.root
        path.focus()
      })
      row.querySelector('button')!.type = 'button'
      view.append(row)
    }
    if (hosts.length) view.append(element('div', 'recent-heading', 'Recent Machines'))
    for (const name of hosts) {
      const btn = element('button', 'recent-machine')
      btn.type = 'button'
      btn.append(icon('remote', 15), element('span', '', name))
      btn.onclick = () => {
        this.host.value = name
        const path = byId<HTMLInputElement>('ssh-path')
        path.value = ''
        this.suggestions()
        path.focus()
      }
      view.append(btn)
    }
  }
  forHost(host: string) {
    return this.entries.filter((item) => item.host === host)
  }
  private async clear() {
    if (
      (await promptUser(
        'Clear recent history?',
        'This removes recent files, folders and SSH history from this list. Your files stay on disk.',
        'Clear History',
      )) !== null
    )
      await this.erase()
  }
  private async erase(item?: Recent) {
    try {
      await forgetRecent(item)
      await this.refresh()
    } catch (e) {
      report(e)
    }
  }
}
