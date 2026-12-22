import { GitInfo, rpc } from './client'
import { action, byId, element, label, report } from './dom'
import { VirtualList } from './VirtualList'

export type Commit = {
  id: string
  parents: string[]
  author: string
  time: number
  message: string
}
type Page = {
  items: Commit[]
  cursor: string
  upstream: string
  states: string
  partial: boolean
}

const limit = 1000
const rowHeight = 48
const day = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

export class GitHistory {
  private view = byId('history-list')
  private toggle = byId('toggle-history')
  private more = byId<HTMLButtonElement>('history-more')
  private list = new VirtualList(this.view, rowHeight, (index: number, row: number) => this.row(index, row))
  private key?: string
  private selected?: string
  private generation = 0
  private commits: Commit[] = []
  private states = ''
  private divider = -1
  private upstream = ''
  private cursor: string | null = ''
  private loading = false
  private failed = false

  constructor(private review: (commit: Commit, status: string) => void) {
    action('toggle-history', () => this.expand(byId('history-body').hidden))
    action('history-more', () => {
      if (this.failed) this.clear()
      void this.load()
    })
    this.view.addEventListener('scroll', this.nearEnd)
    new ResizeObserver(this.nearEnd).observe(this.view)
  }

  update(info: GitInfo) {
    this.toggle.hidden = !info.available
    const key = info.available ? (info.historyKey ?? info.head ?? '') : undefined
    if (this.key === key) return
    this.key = key
    if (!info.available) this.expand(false)
    this.clear()
    this.nearEnd()
  }

  select(id?: string) {
    if (id === this.selected) return
    this.selected = id
    byId('uncommitted').setAttribute('aria-current', String(id === 'working'))
    for (const row of this.view.querySelectorAll<HTMLElement>('.commit-row'))
      row.setAttribute('aria-current', String(id === row.dataset.commit))
  }

  expand(open: boolean) {
    this.toggle.setAttribute('aria-expanded', String(open))
    byId('history-body').hidden = !open
    byId('git-panel').classList.toggle('history-open', open)
    if (open) this.nearEnd()
  }

  private clear() {
    this.generation++
    this.failed = false
    this.commits = []
    this.cursor = this.states = this.upstream = ''
    this.divider = -1
    this.view.scrollTop = 0
    this.list.set([])
    this.more.textContent = ''
    byId('history-upstream').textContent = ''
    this.toggle.title = ''
  }

  private nearEnd = () => {
    if (!this.view.clientHeight || this.failed || this.cursor === null) return
    if (this.view.scrollTop + this.view.clientHeight >= this.view.scrollHeight - 5 * rowHeight)
      void this.load()
  }

  private async load() {
    if (this.key === undefined || this.cursor === null || this.loading || !this.view.clientHeight) return
    const generation = this.generation
    this.loading = true
    this.more.disabled = true
    this.more.textContent = 'Loading history…'
    try {
      const page = await rpc<Page>('gitHistory', { cursor: this.cursor })
      if (generation !== this.generation) return
      const count = this.commits.length + page.items.length
      if (
        count > limit ||
        page.states.length !== count ||
        (page.cursor && (this.cursor === page.cursor || !page.items.length))
      )
        throw new Error('Invalid history page.')
      this.commits.push(...page.items)
      this.states = page.states
      this.upstream = label(page.upstream)
      this.cursor = count < limit && page.cursor ? page.cursor : null
      this.draw()
      this.failed = page.partial && !this.cursor && count < limit
      this.more.disabled = !this.cursor && !this.failed
      if (this.failed)
        this.more.textContent = count ? 'Partial history · Retry' : 'History unavailable · Retry'
      else if (this.cursor) this.more.textContent = page.partial ? 'Partial history · Load more' : 'Load more'
      else if (count === limit) this.more.textContent = '1,000 commit limit'
      else this.more.textContent = count ? 'End of history' : 'No commits yet'
    } catch (error) {
      if (generation !== this.generation) return
      this.failed = true
      this.more.disabled = false
      this.more.textContent = 'Retry history'
      report(error)
    } finally {
      this.loading = false
      this.nearEnd()
    }
  }

  private draw() {
    const order = this.commits.map((_, i) => i)
    const complete = !this.states.includes('?')
    this.divider = -1
    if (complete) {
      // A merge can interleave the two sets. Preserve order within each set
      // and draw one boundary between them, without per-commit badges.
      order.sort((a, b) => Number(this.states[b] === 'U') - Number(this.states[a] === 'U'))
      const firstPushed = order.findIndex((i) => this.states[i] === 'P')
      if (firstPushed > 0) this.divider = firstPushed
    }
    byId('history-upstream').textContent = this.upstream
    this.toggle.title = !this.upstream
      ? 'No remote-tracking branch available'
      : !complete
        ? 'Partial comparison with ' + this.upstream
        : this.divider > 0
          ? 'Commits above the line have not been pushed to ' + this.upstream
          : this.states.startsWith('U')
            ? 'No listed commits pushed to ' + this.upstream
            : 'All listed commits pushed to ' + this.upstream
    this.list.set(order)
  }

  private row(index: number, row: number) {
    const c = this.commits[index]
    const date = new Date(c.time * 1000)
    const author = label(c.author) || 'Unknown author'
    const message = c.message.split(/\r?\n/).map(label).join('\n') || '(No message)'
    const status =
      this.states[index] === 'P'
        ? 'Pushed to ' + this.upstream
        : this.states[index] === 'U'
          ? 'Not pushed to ' + this.upstream
          : 'Push status unknown'
    const meta = author + ' · ' + date.toLocaleString() + '\n' + status
    const btn = element('button', 'commit-row')
    btn.dataset.commit = c.id
    btn.setAttribute('aria-current', String(c.id === this.selected))
    if (row === this.divider) btn.classList.add('push-boundary')
    btn.title = message + '\n\n' + c.id + '\n' + meta
    btn.append(
      element('span', 'commit-subject', message.split('\n', 1)[0]),
      element('code', '', c.id.slice(0, 8)),
      element('span', 'commit-author', author),
      element('time', '', day.format(date)),
    )
    btn.onclick = () => this.review(c, status)
    return btn
  }
}
