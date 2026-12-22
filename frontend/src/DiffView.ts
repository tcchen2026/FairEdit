import { rpc, type GitInfo, type FileInfo } from './client'
import { copyText } from './clipboard'
import { byId, element, label } from './dom'
import { icon } from './icons'
import { countLabel, DiffCard, iconButton, smallButton } from './DiffCard'
import type { FilePatch } from './DiffLines'
import type { Commit } from './GitHistory'
import type { DiskEditor } from './editor'

export type Review =
  | { kind: 'working'; info: GitInfo; path?: string }
  | { kind: 'commit'; commit: Commit; status: string }
  | { kind: 'disk'; path: string; text: string; encoding: string }

type Kind = 'working' | 'staged' | 'unstaged' | 'commit'
type Summary = { files: Record<string, string>; partial: boolean; message: string; base: string }
type Job = (generation: number) => Promise<void>
const perPage = 20
const batch = 6
const modes = { working: 'All', staged: 'Staged', unstaged: 'Unstaged' } as const
const number = (n: number) => n.toLocaleString('en-US')
const short = (s: string) => s.slice(0, 8)

function modeFiles(info: GitInfo, mode: Kind) {
  const files = Object.entries(info.files ?? {})
  if (mode === 'staged') return files.filter(([, xy]) => xy !== '??' && xy[0] !== ' ')
  if (mode === 'unstaged') return files.filter(([, xy]) => xy[1] !== ' ')
  return files
}

// One reusable review tab. Only one Git request can be in flight. Switching
// commits drops queued work immediately and discards the preceding reply.
export class DiffView {
  private node = byId('review')
  private heading = element('div', 'review-heading')
  private tools = element('div', 'review-tools')
  private content = element('div', 'review-content')
  private totals = element('span', 'review-totals')
  private source?: Review
  private files: [string, string][] = []
  private cards: DiffCard[] = []
  private generation = 0
  private busy = false
  private queue: Job[] = []
  private kind: Kind = 'working'
  private parent = 0
  private split = false
  private partial = false
  private disk?: DiskEditor
  private page = 0
  private anchor?: DiffCard
  private resetTop = false
  private frame = 0
  private rows = 0
  private bytes = 0
  title = 'Diff'

  constructor(
    private open: (path: string) => void,
    private refreshStatus: () => void,
  ) {
    this.node.append(this.heading, this.tools, this.content)
    // Keep a jumped-to file in view while earlier cards grow, until the
    // user takes over scrolling or interacts with the review.
    for (const event of ['wheel', 'pointerdown', 'keydown', 'touchstart']) {
      this.node.addEventListener(event, () => (this.anchor = undefined), { passive: true })
    }
  }

  get selected() {
    if (this.source?.kind === 'commit') return this.source.commit.id
    return this.source?.kind === 'working' ? 'working' : undefined
  }

  focus() {
    if (this.disk) this.disk.focus()
    else this.node.focus({ preventScroll: true })
  }

  visible(value: boolean) {
    this.node.hidden = !value
    if (value) {
      if (this.resetTop) this.node.scrollTop = 0
      this.resetTop = false
      this.position()
      void this.pump()
    }
  }

  private enqueue(job: Job, urgent = false) {
    if (urgent) this.queue.unshift(job)
    else this.queue.push(job)
    void this.pump()
  }

  private async pump() {
    if (this.busy) return
    this.busy = true
    try {
      while (!this.node.hidden && this.queue.length) {
        const generation = this.generation
        try {
          await this.queue.shift()!(generation)
        } catch (e) {
          if (generation === this.generation) this.note(String(e), true)
        }
      }
    } finally {
      this.busy = false
    }
  }

  private clearPage() {
    this.generation++
    this.queue = []
    this.cards = []
    this.rows = this.bytes = 0
    this.anchor = undefined
    cancelAnimationFrame(this.frame)
    this.resetTop = this.node.hidden
    this.node.scrollTop = 0
    this.disk?.dispose()
    this.disk = undefined
    this.tools.replaceChildren()
    this.content.replaceChildren()
    this.totals.replaceChildren()
  }

  reset() {
    this.clearPage()
    this.heading.replaceChildren()
    this.files = []
    this.source = undefined
  }

  updateStatus(info: GitInfo) {
    if (info.available && this.source?.kind === 'working') {
      const path = this.anchor?.path
      this.present({ kind: 'working', info, path }, this.kind)
    }
  }

  present(source: Review, kind?: Kind, parent = 0) {
    this.reset()
    this.source = source
    this.partial = false
    this.parent = parent
    this.node.classList.toggle('disk-review', source.kind === 'disk')
    if (source.kind === 'disk') {
      this.title = 'Compare with Disk'
      this.showDisk(source)
      return
    }
    if (source.kind === 'working') {
      this.kind = kind ?? 'working'
      this.title = 'Uncommitted Changes'
      this.showWorking(source.info, source.path)
      return
    }
    this.kind = 'commit'
    const commit = source.commit
    this.title = 'Commit ' + short(commit.id)
    this.commitHeading(commit, source.status, commit.message)
    this.note('Reading changed files…')
    this.enqueue(async (generation) => {
      const result = await rpc<Summary>('gitCommitFiles', { revision: commit.id, parent })
      if (generation !== this.generation) return
      if (result.base !== (commit.parents[parent] ?? '')) throw new Error('The commit parent changed.')
      this.commitHeading(commit, source.status, result.message)
      this.partial = result.partial
      this.list(Object.entries(result.files))
    })
  }

  private note(message: string, retry = false) {
    const note = element('div', 'review-empty', label(message))
    if (retry) note.append(smallButton('Retry', () => this.retry()))
    this.content.replaceChildren(note)
  }

  private retry() {
    if (this.source?.kind === 'working') this.refreshStatus()
    else if (this.source) this.present(this.source, undefined, this.parent)
  }

  private commitHeading(c: Commit, status: string, message: string) {
    const [subject, ...body] = message.split(/\r?\n/).map(label)
    const title = element('h2', '', subject || '(No message)')
    if (subject.length > 240) {
      title.textContent = subject.slice(0, 237) + '…'
      title.title = subject
    }
    const hash = smallButton(short(c.id), () => void copyText(c.id), c.id + ' · Copy commit ID')
    hash.id = 'commit-hash'
    hash.append(icon('copy', 13))
    hash.setAttribute('aria-label', 'Copy commit ID')
    const meta = element('div', 'review-meta')
    meta.id = 'commit-meta'
    meta.append(
      hash,
      element('span', '', label(c.author) || 'Unknown author'),
      element('time', '', new Date(c.time * 1000).toLocaleString()),
      element('span', '', status),
    )
    if (c.parents.length > 1) {
      const parents = element('select')
      parents.setAttribute('aria-label', 'Compare with parent')
      c.parents.forEach((p, i) => parents.add(new Option('Parent ' + (i + 1) + ' · ' + short(p), String(i))))
      parents.value = String(this.parent)
      parents.onchange = () =>
        this.present({ kind: 'commit', commit: c, status }, undefined, Number(parents.value))
      meta.append(parents)
    } else if (c.parents.length) {
      const parent = c.parents[0]
      meta.append(
        smallButton('Parent ' + short(parent), () => void copyText(parent), parent + ' · Copy parent ID'),
      )
    } else meta.append(element('span', '', 'Initial commit'))
    const description = element('div', '', body.join('\n').trim())
    description.id = 'commit-message'
    description.hidden = !description.textContent
    this.heading.replaceChildren(title, meta, description)
  }

  private showWorking(info: GitInfo, path?: string) {
    const title = element('h2', '', 'Uncommitted Changes')
    const meta = element('div', 'review-meta')
    const branch = info.detached ? 'Detached HEAD' : label(info.head ?? 'HEAD')
    const base = info.revision ? branch + ' · ' + short(info.revision) : branch + ' · No commits yet'
    const description =
      this.kind === 'staged'
        ? 'HEAD → Index'
        : this.kind === 'unstaged'
          ? 'Index → Working tree'
          : 'HEAD → Working tree'
    meta.append(
      element('span', '', base),
      element('span', '', description),
      element('span', '', 'Saved files only'),
    )
    const group = element('div', 'review-filters')
    for (const mode of Object.keys(modes) as (keyof typeof modes)[]) {
      const count = modeFiles(info, mode).length
      const button = smallButton(modes[mode] + '  ' + number(count), () =>
        this.present({ kind: 'working', info }, mode),
      )
      button.setAttribute('aria-pressed', String(this.kind === mode))
      group.append(button)
    }
    this.heading.replaceChildren(title, meta, group)
    this.partial = !!info.partial
    this.list(modeFiles(info, this.kind), path)
  }

  private list(files: [string, string][], path?: string) {
    this.files = files.sort(([a], [b]) => a.localeCompare(b))
    const index = path ? files.findIndex(([file]) => file === path) : 0
    this.drawPage(Math.max(0, index), !!path)
  }

  private layoutButtons() {
    const box = element('div', 'review-switch')
    for (const split of [false, true]) {
      const button = smallButton(split ? 'Split' : 'Unified', () => {
        this.split = split
        for (const item of box.children) item.setAttribute('aria-pressed', String(item === button))
        for (const card of this.cards) card.layout(split)
        this.disk?.layout(split)
      })
      button.setAttribute('aria-pressed', String(split === this.split))
      box.append(button)
    }
    return box
  }

  private drawPage(index: number, jump = false) {
    this.clearPage()
    this.page = Math.floor(index / perPage)
    const start = this.page * perPage
    const total = this.files.length
    const end = Math.min(total, start + perPage)
    const select = element('select', 'review-jump')
    select.setAttribute('aria-label', 'Jump to changed file')
    select.add(new Option(number(total) + (total === 1 ? ' changed file' : ' changed files'), ''))
    this.files.forEach(([path, xy], i) => select.add(new Option(xy.trim() + '  ' + label(path), String(i))))
    select.disabled = !total
    select.onchange = () => {
      if (!select.value) return
      const i = Number(select.value)
      select.value = ''
      if (i < start || i >= end) this.drawPage(i, true)
      else this.reveal(i - start)
    }
    this.tools.append(select, this.totals)
    if (this.partial) {
      const warning = element('span', 'review-partial', 'Partial')
      warning.title = 'The repository may have more changed files than this list shows.'
      this.tools.append(warning)
    }
    this.tools.append(element('div', 'grow'))
    if (total > perPage) this.tools.append(this.pages())
    if (total) {
      const collapse = iconButton('collapse', 'Collapse all diffs', () => {
        const hide = collapse.classList.toggle('collapsed')
        for (const card of this.cards) card.collapse(hide)
        collapse.title = hide ? 'Expand all diffs' : 'Collapse all diffs'
        collapse.setAttribute('aria-label', collapse.title)
      })
      this.tools.append(collapse, this.layoutButtons())
    }
    this.tools.append(iconButton('refresh', 'Refresh diff', () => this.retry()))
    if (!total) {
      this.note(
        this.partial
          ? 'No changes found in the available data. The comparison is partial.'
          : 'No changes in this comparison.',
      )
      return
    }
    for (let i = start; i < end; i++) {
      const [path, xy] = this.files[i]
      const card: DiffCard = new DiffCard(
        path,
        this.kind === 'staged' ? xy[0] : this.kind === 'unstaged' && xy !== '??' ? xy[1] : xy,
        (page) => {
          this.anchor = card
          this.position()
          this.load([card], true, page)
        },
        this.kind === 'commit' || xy.includes('D') || this.kind === 'staged'
          ? undefined
          : () => this.open(path),
      )
      this.cards.push(card)
      this.content.append(card.node)
    }
    if (total > perPage) this.content.append(this.pages())
    if (jump) this.reveal(index - start)
    this.updateTotals()
    this.load(this.anchor ? [this.anchor, ...this.cards.filter((c) => c !== this.anchor)] : this.cards)
  }

  private pages() {
    const box = element('div', 'review-pages')
    const prev = iconButton('left', 'Previous files', () => this.drawPage((this.page - 1) * perPage))
    const next = iconButton('right', 'Next files', () => this.drawPage((this.page + 1) * perPage))
    prev.disabled = this.page === 0
    next.disabled = (this.page + 1) * perPage >= this.files.length
    box.append(
      prev,
      element(
        'span',
        '',
        this.page * perPage + 1 + '–' + Math.min(this.files.length, (this.page + 1) * perPage),
      ),
      next,
    )
    return box
  }

  private reveal(index: number) {
    const card = this.cards[index]
    if (!card) return
    card.collapse(false)
    this.anchor = card
    this.position()
  }

  private position() {
    if (!this.anchor || this.node.hidden) return
    cancelAnimationFrame(this.frame)
    this.frame = requestAnimationFrame(() => this.anchor?.node.scrollIntoView({ block: 'start' }))
  }

  private updateTotals() {
    let added = 0,
      removed = 0,
      counted = 0
    for (const { patch } of this.cards) {
      if (patch && (patch.state === 'text' || patch.added || patch.removed)) {
        counted++
        added += patch.added
        removed += patch.removed
      }
    }
    this.totals.replaceChildren(countLabel(added, removed))
    if (counted < this.files.length) {
      const detail = element('span', 'count-scope', counted + '/' + this.files.length)
      detail.title = 'Only files with computed line counts are included.'
      this.totals.append(detail)
    }
  }

  private load(cards: DiffCard[], full = false, page = 0) {
    this.enqueue(async (generation) => {
      const source = this.source
      if (!source || source.kind === 'disk') return
      const revision = source.kind === 'commit' ? source.commit.id : source.info.revision || ''
      const paths = cards.slice(0, batch).map((c) => c.path)
      let items: FilePatch[]
      try {
        const result = await rpc<{ items: FilePatch[] }>('gitDiff', {
          kind: this.kind,
          revision,
          parent: this.parent,
          paths,
          full,
          page,
        })
        if (generation !== this.generation) return
        items = result.items
        if (!items.length || items.length > paths.length) throw new Error('Invalid diff reply.')
      } catch (e) {
        if (generation === this.generation) for (const card of cards) card.unavailable(label(String(e)))
        return
      }
      items.forEach((p, i) => {
        const bytes = p.hunks?.reduce((n, h) => n + h.text.length, 0) ?? 0
        const rows = p.hunks?.reduce((n, h) => n + h.text.split('\n').length, 0) ?? 0
        const limit = !full && !!bytes && (this.rows + rows > 1400 || this.bytes + bytes > 320 * 1024)
        if (!limit && !full) {
          this.bytes += bytes
          this.rows += rows
        }
        cards[i].show(p, page, limit, this.split)
      })
      this.updateTotals()
      this.position()
      if (items.length < cards.length) this.load(cards.slice(items.length))
    }, full)
  }

  private showDisk(source: Extract<Review, { kind: 'disk' }>) {
    this.heading.append(element('h2', '', label(source.path)))
    this.tools.append(
      element('span', '', 'On disk → Editor snapshot'),
      element('div', 'grow'),
      smallButton('Open editor', () => this.open(source.path)),
      this.layoutButtons(),
    )
    this.note('Reading the saved file…')
    this.enqueue(async (generation) => {
      const [doc, engine] = await Promise.all([
        rpc<FileInfo>('open', { path: source.path, encoding: source.encoding }),
        import('./editor'),
      ])
      if (generation !== this.generation) return
      if (
        doc.mode !== 'editor' ||
        doc.text === undefined ||
        doc.text.includes('\0') ||
        (doc.text.includes('�') && doc.readonly)
      ) {
        this.note('The saved file is outside the text comparison limits.')
        return
      }
      this.content.replaceChildren()
      this.disk = engine.compareWithDisk(this.content, source.path, doc.text, source.text, this.split)
    })
  }
}
