import { element } from './dom'

type Side = { mode: string; size: string; format: string }
type Hunk = { old: number; new: number; text: string }
export type FilePatch = {
  state: 'text' | 'deferred' | 'binary' | 'large' | 'encoding' | 'unavailable' | 'conflict' | 'changed'
  before: Side
  after: Side
  added: number
  removed: number
  coarse: boolean
  pages: number
  hunks?: Hunk[]
}

type Line = {
  kind: string
  old: number
  next: number
  text: string
  noNewline?: boolean
  emphasis?: [number, number]
}

// Keep tabs intact. Make control characters that could disguise a change
// visible and never give repository text to an HTML parser.
function lines(hunk: Hunk) {
  let old = hunk.old,
    next = hunk.new
  const rows: Line[] = []
  for (const record of hunk.text.split('\n')) {
    if (!record) continue
    if (record === '\\') {
      if (rows.length) rows[rows.length - 1].noNewline = true
      continue
    }
    const kind = record[0]
    rows.push({
      kind,
      old: kind === '+' ? 0 : old++,
      next: kind === '-' ? 0 : next++,
      text: record.slice(1).replace(/[\u0000-\u0008\u000a-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '�'),
    })
  }
  return rows
}

// Emphasize the changed part of a replacement without running another diff
// algorithm per line. Keep surrogate pairs intact at either boundary.
function emphasize(left: Line, right: Line) {
  const a = left.text,
    b = right.text
  if (a === b || a.length + b.length > 4096) return
  let start = 0,
    end = 0
  const length = Math.min(a.length, b.length)
  while (start < length && a[start] === b[start]) start++
  if (start && /[\ud800-\udbff]/.test(a[start - 1])) start--
  while (end < length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  if (end && /[\udc00-\udfff]/.test(a[a.length - end])) end--
  if (start + end < 2) return
  left.emphasis = [start, a.length - end]
  right.emphasis = [start, b.length - end]
}

function appendLine(host: HTMLElement, line: Line | undefined, side?: 'old' | 'next') {
  const row = element('div', 'patch-line')
  host.append(row)
  if (!line) {
    row.classList.add('missing')
    return
  }
  if (line.kind !== ' ') row.classList.add(line.kind === '+' ? 'insert' : 'remove')
  if (side !== 'next') row.append(element('span', 'patch-number', String(line.old || '')))
  if (side !== 'old') row.append(element('span', 'patch-number', String(line.next || '')))
  row.append(element('span', 'patch-sign', line.kind))
  const code = element('code')
  if (line.emphasis) {
    const [start, end] = line.emphasis
    code.append(
      line.text.slice(0, start),
      element('mark', '', line.text.slice(start, end)),
      line.text.slice(end),
    )
  } else code.textContent = line.text
  if (line.noNewline) code.append(element('span', 'no-newline', 'No newline at end of file'))
  row.append(code)
}

export function renderHunks(patch: FilePatch, split: boolean) {
  const view = element('div', 'patch-code' + (split ? ' split' : ''))
  for (const h of patch.hunks ?? []) {
    const rows = lines(h)
    const left = rows.filter((line) => line.old).length
    const right = rows.filter((line) => line.next).length
    const before = left ? h.old : h.old - 1
    const after = right ? h.new : h.new - 1
    view.append(
      element('div', 'patch-range', '@@ -' + before + ',' + left + ' +' + after + ',' + right + ' @@'),
    )
    for (let i = 0; i < rows.length; ) {
      if (rows[i].kind === ' ') {
        if (split) {
          appendLine(view, rows[i], 'old')
          appendLine(view, rows[i], 'next')
        } else appendLine(view, rows[i])
        i++
        continue
      }
      const removed: Line[] = [],
        inserted: Line[] = []
      while (i < rows.length && rows[i].kind !== ' ') {
        const line = rows[i++]
        if (line.kind === '-') removed.push(line)
        else inserted.push(line)
      }
      for (let n = 0; n < Math.min(removed.length, inserted.length); n++) emphasize(removed[n], inserted[n])
      if (split) {
        for (let n = 0; n < Math.max(removed.length, inserted.length); n++) {
          appendLine(view, removed[n], 'old')
          appendLine(view, inserted[n], 'next')
        }
      } else {
        for (const line of removed) appendLine(view, line)
        for (const line of inserted) appendLine(view, line)
      }
    }
  }
  return view
}
