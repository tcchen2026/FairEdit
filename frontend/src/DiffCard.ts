import { sizeLabel } from './client'
import { copyText } from './clipboard'
import { element, label } from './dom'
import { fileIcon, icon } from './icons'
import { renderHunks, type FilePatch } from './DiffLines'

const messages = {
  binary: 'Binary content. No text diff available.',
  large: 'Outside text diff limits (2 MiB per file, 60,000 lines, 16 KiB per line).',
  encoding: 'This file cannot be decoded without losing data.',
  unavailable: 'The file or Git object could not be read.',
  conflict: 'Unmerged index entry. Use All to compare the working file with HEAD.',
  changed: 'The file changed while it was being read.',
  deferred: 'Large diff omitted.',
}

export function countLabel(added: number, removed: number) {
  const counts = element('span', 'patch-counts')
  counts.append(
    element('span', 'plus', '+' + added.toLocaleString('en-US')),
    element('span', 'minus', '−' + removed.toLocaleString('en-US')),
  )
  counts.title = added + ' additions, ' + removed + ' deletions'
  return counts
}

export function smallButton(text: string, run: () => void, title = text) {
  const btn = element('button', 'review-action', text)
  btn.title = title
  btn.onclick = run
  return btn
}

export function iconButton(name: string, title: string, run: () => void) {
  const btn = smallButton('', run, title)
  btn.setAttribute('aria-label', title)
  btn.append(icon(name, 16))
  return btn
}

function metadata(patch: FilePatch) {
  const { before, after } = patch
  const transition = (a: string, b: string) => (a && b && a !== b ? a + ' → ' + b : a || b)
  const size = (s: string) => (s ? sizeLabel(Number(s)) : '')
  const modes = transition(before.mode, after.mode)
  const format = transition(before.format, after.format)
  return [modes === '100644' ? '' : modes, format, transition(size(before.size), size(after.size))]
    .filter(Boolean)
    .join(' · ')
}

export class DiffCard {
  readonly node = element('section', 'diff-card')
  private head = element('div', 'diff-card-head')
  private toggle = element('button', 'diff-toggle')
  private stats = element('div', 'diff-card-stats')
  private body = element('div', 'diff-card-body')
  private page = 1
  private pending = true
  private limited = false
  private split = false
  patch?: FilePatch

  constructor(
    readonly path: string,
    status: string,
    private load: (page: number) => void,
    private open?: () => void,
  ) {
    this.node.dataset.path = path
    const name = label(path)
    this.toggle.title = name
    this.toggle.setAttribute('aria-expanded', 'true')
    this.toggle.onclick = () => this.collapse(!this.body.hidden)
    this.toggle.append(icon('expanded'), fileIcon(path), element('span', 'diff-path', name))
    const code = status === '??' ? 'A' : status.trim().at(-1) || 'M'
    const flag = element('span', 'diff-kind state-' + code, status.trim())
    flag.title =
      status.length === 2
        ? status === '??'
          ? 'Untracked'
          : 'Index / worktree · ' + status
        : (
            { A: 'Added', D: 'Deleted', M: 'Modified', T: 'Type changed', U: 'Unmerged' } as Record<
              string,
              string
            >
          )[status]
    this.head.append(
      this.toggle,
      iconButton('copy', 'Copy relative path', () => void copyText(path)),
      this.stats,
      flag,
    )
    this.node.append(this.head, this.body)
    this.body.append(element('div', 'patch-note', 'Loading diff…'))
  }

  collapse(hide: boolean) {
    this.body.hidden = hide
    this.toggle.setAttribute('aria-expanded', String(!hide))
  }

  layout(split: boolean) {
    if (this.split === split) return
    this.split = split
    if (!this.pending && this.patch?.hunks) this.render()
  }

  // Keep counts when the combined page exceeds the automatic render budget.
  show(patch: FilePatch, page: number, limited: boolean, split: boolean) {
    this.pending = false
    this.limited = limited
    this.patch = limited ? { ...patch, state: 'deferred', hunks: undefined } : patch
    this.page = page || 1
    this.split = split
    this.render()
  }

  unavailable(message: string) {
    this.pending = false
    const note = element('div', 'patch-note', message)
    note.append(smallButton('Retry', () => this.request(this.page)))
    this.body.replaceChildren(note)
  }

  private request(page: number) {
    if (this.pending) return
    this.pending = true
    this.body.replaceChildren(element('div', 'patch-note', 'Loading diff…'))
    this.load(page)
  }

  private render() {
    const p = this.patch!
    this.stats.replaceChildren()
    this.body.replaceChildren()
    const detail = metadata(p)
    if (detail) this.stats.append(element('span', 'diff-file-meta', detail))
    this.head.title = detail
    if (p.state === 'text' || p.added || p.removed) this.stats.append(countLabel(p.added, p.removed))
    if (this.open && p.after.mode.startsWith('100'))
      this.stats.append(smallButton('Open file', this.open, 'Open the working file'))
    if (p.state !== 'text') {
      const note = element(
        'div',
        'patch-note',
        this.limited ? 'Diff omitted to keep this page responsive.' : messages[p.state],
      )
      if (p.state === 'deferred' || p.state === 'changed' || p.state === 'unavailable')
        note.append(smallButton(p.state === 'deferred' ? 'Load diff' : 'Retry', () => this.request(0)))
      this.body.append(note)
      return
    }
    if (p.coarse) this.body.append(element('div', 'patch-note', 'Complex edit shown as one replacement.'))
    if (p.pages > 1) {
      const pager = element('div', 'patch-pages')
      const prev = smallButton('Previous', () => this.request(this.page - 1))
      const next = smallButton('Next', () => this.request(this.page + 1))
      prev.disabled = this.page === 1
      next.disabled = this.page >= p.pages
      pager.append(prev, element('span', '', 'Page ' + this.page + ' of ' + p.pages), next)
      this.body.append(pager)
    }
    if (p.hunks?.length) this.body.append(renderHunks(p, this.split))
    else
      this.body.append(
        element(
          'div',
          'patch-note',
          !p.before.mode && p.after.mode
            ? 'Empty file added.'
            : p.before.mode && !p.after.mode
              ? 'Empty file deleted.'
              : p.before.mode !== p.after.mode
                ? 'File mode changed. Text is unchanged.'
                : p.before.format !== p.after.format
                  ? 'Encoding or line endings changed.'
                  : 'No text changes.',
        ),
      )
  }
}
