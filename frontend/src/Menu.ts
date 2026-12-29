import { byId, element } from './dom'
import { icon } from './icons'
import { ipad, shortcutLabel } from './ipad'

export type Item =
  | null
  | [title: string, run: () => void, shortcut?: string, enabled?: boolean, selected?: boolean]

export let contextMenu: (items: Item[], x: number, y: number, anchor: HTMLElement) => void

export function bindMenus(items: (name: string) => Item[]) {
  const popup = byId('popup')
  let anchor: HTMLElement | undefined
  const close = (focus = false) => {
    popup.hidden = true
    popup.replaceChildren()
    anchor?.classList.remove('on')
    if (anchor?.dataset.menu) anchor.setAttribute('aria-expanded', 'false')
    if (focus) anchor?.focus()
    anchor = undefined
  }
  type Position = Pick<DOMRect, 'left' | 'bottom' | 'top'>
  let origin: Position | undefined
  const position = (rect: Position) => {
    origin = rect
    popup.style.left = Math.max(4, Math.min(rect.left, innerWidth - popup.offsetWidth - 4)) + 'px'
    popup.style.top =
      (rect.bottom + popup.offsetHeight + 8 > innerHeight
        ? Math.max(4, rect.top - popup.offsetHeight - 4)
        : rect.bottom + 4) + 'px'
  }
  const render = (choices: Item[], rect: Position) => {
    popup.replaceChildren()
    for (const choice of choices) {
      if (!choice) {
        popup.append(element('hr'))
        continue
      }
      const [title, run, shortcut, enabled = true, selected] = choice
      const btn = element('button', '', title)
      btn.setAttribute('role', 'menuitem')
      btn.disabled = !enabled
      if (shortcut) btn.append(element('span', '', shortcutLabel(shortcut)))
      if (selected) btn.append(icon('check'))
      btn.onclick = () => {
        close()
        run()
      }
      popup.append(btn)
    }
    popup.hidden = false
    position(rect)
    const first = popup.querySelector<HTMLButtonElement>('button:enabled') ?? popup
    first.focus({ preventScroll: true })
  }
  contextMenu = (choices, x, y, source) => {
    close()
    anchor = source
    render(choices, { left: x, top: y, bottom: y })
  }
  const open = (button: HTMLButtonElement) => {
    const again = anchor === button
    close()
    if (again) return
    anchor = button
    anchor.classList.add('on')
    anchor.setAttribute('aria-expanded', 'true')
    render(items(button.dataset.menu!), button.getBoundingClientRect())
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-menu]')) {
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.onclick = () => open(button)
  }
  document.addEventListener('pointerdown', (e) => {
    if (
      anchor &&
      !popup.contains(e.target as Node) &&
      (!anchor.dataset.menu || !anchor.contains(e.target as Node))
    )
      close()
  })
  document.addEventListener('focusin', (e) => {
    if (anchor && e.target !== anchor && !popup.contains(e.target as Node)) close()
  })
  window.addEventListener('blur', () => close())
  window.addEventListener('resize', () => {
    // Taking menu focus dismisses the iPad keyboard and resizes the whole view.
    if (ipad && origin && anchor?.isConnected)
      position(anchor.dataset.menu ? anchor.getBoundingClientRect() : origin)
    else close()
  })
  popup.tabIndex = -1
  popup.oncontextmenu = (e) => e.preventDefault()
  popup.onkeydown = (e) => {
    const buttons = Array.from(popup.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const i = buttons.findIndex((b) => b === document.activeElement)
    if (e.key === 'Escape') close(true)
    else if (e.key === 'Tab') {
      close(true)
      return
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      buttons[(i + buttons.length + (e.key === 'ArrowUp' ? -1 : 1)) % buttons.length]?.focus()
    } else return
    e.preventDefault()
  }
}
