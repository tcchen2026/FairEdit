import { GitInfo, listen, rpc } from './client'
import { ipad } from './ipad'
import { copyText } from './clipboard'
import type { Item } from './Menu'
import { entryIcon, markBlockedEntry } from './icons'
import { action, byId, element, label } from './dom'

import { VirtualList } from './VirtualList'
import { GitHistory } from './GitHistory'
import type { Review } from './DiffView'

export class GitView {
  private history = new GitHistory((commit, status) => this.review({ kind: 'commit', commit, status }))
  private info: GitInfo = { available: false }
  private readonly rowHeight = ipad ? 42 : 29
  private list = new VirtualList(byId('changes'), this.rowHeight, (entry: [string, string]) =>
    this.row(...entry),
  )
  private symlinks = new Set<string>()
  private timer = 0
  private firstChange = 0
  private generation = 0
  private enabled = false
  private running = false
  private requested = false
  constructor(
    private review: (source: Review) => void,
    private notify: (git: GitInfo, manual: boolean) => void,
  ) {
    action('refresh-git', () => this.refresh())
    action('uncommitted', () => this.working())
    listen('gitDirty', () => this.changed())
  }
  private working(path?: string) {
    if (!this.info.available) return
    this.review({ kind: 'working', info: this.info, path })
    if (this.firstChange) void this.refresh()
  }
  select(id?: string) {
    this.history.select(id)
  }
  commands(show: () => void): Item[] {
    const { available, head, detached, revision } = this.info
    if (!available) return []
    const items: Item[] = [
      [
        'Show Commit History',
        () => {
          show()
          this.history.expand(true)
        },
      ],
      ['Show Uncommitted Changes', () => this.working()],
      ['Refresh Git Status', () => this.refresh()],
    ]
    if (head && detached === false) items.push(['Copy Branch Name', () => copyText(label(head))])
    if (revision) items.push(['Copy Commit ID', () => copyText(revision)])
    return items
  }
  reset(enabled: boolean) {
    this.generation++
    this.running = false
    this.requested = false
    this.enabled = enabled
    this.firstChange = 0
    clearTimeout(this.timer)
    this.draw({ available: false })
    if (enabled) this.refresh()
  }
  changed() {
    if (!this.enabled) return
    if (!this.firstChange) this.firstChange = performance.now()
    clearTimeout(this.timer)
    this.timer = window.setTimeout(
      () => this.refresh(false),
      Math.max(0, Math.min(5000, this.firstChange + 30000 - performance.now())),
    )
    if (!byId('git-label').hidden) byId('git-label').title = 'Pending changes · Click to inspect'
  }
  async refresh(manual = true) {
    if (!this.enabled) return
    this.firstChange = 0
    clearTimeout(this.timer)
    if (this.running) {
      this.requested = true
      return
    }
    const epoch = this.generation
    this.running = true
    try {
      const git = await rpc<GitInfo>('git')
      if (epoch === this.generation) this.draw(git, manual)
    } catch {
      if (epoch === this.generation) this.draw({ available: false, partial: true })
    } finally {
      if (epoch === this.generation) {
        this.running = false
        if (this.requested) {
          this.requested = false
          void this.refresh()
        }
      }
    }
  }
  private draw(info: GitInfo, manual = false) {
    this.info = info
    this.notify(info, manual)
    const branch = label(info.head || '')
    byId('branch-row').hidden = !info.available
    byId('branch').textContent = branch
    byId('git-label').hidden = !info.available
    byId('git-label').title = info.partial ? 'Partial Git status' : 'Git status'
    byId('git-caption').textContent = branch + (info.partial ? ' · Partial' : '')
    const files = Object.entries(info.files || {}).sort(([a], [b]) => a.localeCompare(b))
    const message = info.available
      ? (info.partial ? 'Partial status' : files.length ? 'Changes' : 'No changes') +
        ' · ' +
        files.length +
        (files.length === 1 ? ' path' : ' paths')
      : info.partial
        ? 'Git metadata unavailable or unsupported'
        : 'No Git repository at this folder root.'
    byId('git-summary').textContent = message
    this.symlinks = new Set(info.symlinks ?? [])
    byId('changes').style.setProperty('--changes-height', files.length * this.rowHeight + 'px')
    this.list.set(files)
    byId('uncommitted-count').textContent =
      info.partial && !files.length ? 'Partial' : String(files.length) + (info.partial ? '+' : '')
    this.history.update(info)
  }
  private row(path: string, xy: string) {
    const btn = element('button', 'hit')
    const link = this.symlinks.has(path)
    const entry = { name: path, blocked: link, symlink: link }
    btn.title = label(path)
    btn.append(entryIcon(entry), element('span', '', label(path)))
    if (link) markBlockedEntry(btn, entry, path)
    btn.title += ' · ' + (xy === '??' ? 'Untracked' : 'Index / worktree: ' + xy)
    btn.append(element('code', 'gitFlag state-' + xy.trim().at(-1), xy))
    btn.onclick = () => this.working(path)
    return btn
  }
}
