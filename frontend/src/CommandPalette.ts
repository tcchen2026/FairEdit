import { shortcutLabel } from './ipad'
import { byId, element } from './dom'
import type { Item } from './Menu'

export type CommandGroup = [name: string, items: Item[]]
type Command = {
  group: string
  title: string
  run: () => void
  shortcut?: string
  checked?: boolean
}
type Match = { command: Command; score: number; marks: Set<number> }

// Prefer adjacent letters and word starts. A sparse match still lets "ursn"
// select "Update Remote Service Now" without a command index or a network call.
function match(command: Command, words: string[]): Match | undefined {
  const title = command.title.toLowerCase()
  const group = command.group.toLowerCase()
  const marks = new Set<number>()
  let score = 0
  for (const word of words) {
    const at = title.indexOf(word)
    if (at >= 0) {
      score += at === 0 ? 100 : title[at - 1] === ' ' ? 85 : 65
      for (let i = at; i < at + word.length; i++) marks.add(i)
    } else if (group.includes(word)) {
      score += 45
    } else {
      let last = -1
      let bonus = 0
      for (const letter of word) {
        const i = title.indexOf(letter, last + 1)
        if (i < 0) return
        if (i === 0 || title[i - 1] === ' ' || i === last + 1) bonus++
        marks.add(i)
        last = i
      }
      score += 10 + Math.min(bonus, 20)
    }
  }
  return { command, score, marks }
}

export class CommandPalette {
  private dialog = byId<HTMLDialogElement>('command-palette')
  private input = byId<HTMLInputElement>('command-query')
  private list = byId('command-list')
  private commands: Command[] = []
  private results: Match[] = []
  private active = -1
  private previous?: HTMLElement

  constructor(private groups: () => CommandGroup[]) {
    this.input.oninput = () => this.filter()
    this.input.onkeydown = (event) => {
      if (event.isComposing) return
      const count = this.results.length
      switch (event.key) {
        case 'ArrowDown':
        case 'ArrowUp':
          if (count) this.select((this.active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count)
          break
        case 'PageDown':
        case 'PageUp': {
          const step = Math.max(1, Math.floor(this.list.clientHeight / 32))
          if (count)
            this.select(
              Math.min(count - 1, Math.max(0, this.active + (event.key === 'PageDown' ? step : -step))),
            )
          break
        }
        case 'Enter':
          if (!event.repeat) this.execute(this.active)
          break
        case 'Escape':
          this.close()
          break
        default:
          return
      }
      event.preventDefault()
      event.stopPropagation()
    }
    this.dialog.oncancel = (event) => {
      event.preventDefault()
      this.close()
    }
    this.dialog.onclick = (event) => {
      if (event.target !== this.dialog) return
      const { left, right, top, bottom } = this.dialog.getBoundingClientRect()
      if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom)
        this.close()
    }
  }

  show() {
    if (document.querySelector('dialog[open]')) return
    this.previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    // Capture the current editor or terminal selection before the input takes focus.
    for (const [group, items] of this.groups()) {
      for (const item of items) {
        if (!item || item[3] === false) continue
        const [title, run, shortcut, , checked] = item
        this.commands.push({ group, title, run, shortcut, checked })
      }
    }
    this.input.value = ''
    this.dialog.showModal()
    this.input.focus()
    this.filter()
  }

  close() {
    if (!this.dialog.open) return
    this.dialog.close()
    this.list.replaceChildren()
    this.commands = []
    this.results = []
    this.input.value = ''
    if (this.previous?.isConnected && this.previous !== document.activeElement)
      this.previous.focus({ preventScroll: true })
    this.previous = undefined
  }

  private execute(index: number) {
    const choice = this.results[index]
    if (!choice || !this.dialog.open) return
    // Close synchronously so commands can focus a terminal or open another dialog.
    this.close()
    choice.command.run()
  }

  private filter() {
    const words = this.input.value.toLowerCase().replace(/^\s*>/, '').trim().split(/\s+/).filter(Boolean)
    this.results = []
    for (const command of this.commands) {
      const result = match(command, words)
      if (result) this.results.push(result)
    }
    this.results.sort((a, b) => b.score - a.score)
    const rows = document.createDocumentFragment()
    this.results.forEach(({ command, marks }, i) => {
      const { title, group, shortcut, checked } = command
      const row = element('div', 'command-row')
      row.id = 'command-option-' + i
      row.setAttribute('role', 'option')
      row.setAttribute('aria-label', group + ' · ' + title + (checked ? ' · Current' : ''))
      row.setAttribute('aria-selected', 'false')
      const name = element('span', 'command-name')
      for (let start = 0; start < title.length; ) {
        const hit = marks.has(start)
        let end = start + 1
        while (end < title.length && marks.has(end) === hit) end++
        const text = title.slice(start, end)
        name.append(hit ? element('mark', '', text) : text)
        start = end
      }
      row.append(name)
      if (checked) row.append(element('span', 'command-current', 'Current'))
      row.append(element('span', 'command-group', group))
      if (shortcut) row.append(element('kbd', '', shortcutLabel(shortcut)))
      row.onmousedown = (event) => event.preventDefault()
      row.onmousemove = (e) => {
        if (e.movementX || e.movementY) this.select(i, false)
      }
      row.onclick = () => this.execute(i)
      rows.append(row)
    })
    this.active = -1
    this.input.removeAttribute('aria-activedescendant')
    this.list.replaceChildren(rows)
    this.list.scrollTop = 0
    byId('command-empty').hidden = this.results.length > 0
    if (this.results.length) this.select(0)
  }

  private select(index: number, scroll = true) {
    if (this.active === index) return
    this.list.children[this.active]?.setAttribute('aria-selected', 'false')
    const next = this.list.children[index]
    this.active = index
    next.setAttribute('aria-selected', 'true')
    this.input.setAttribute('aria-activedescendant', next.id)
    if (scroll) next.scrollIntoView({ block: 'nearest' })
  }
}
