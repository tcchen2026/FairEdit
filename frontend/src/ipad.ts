// Set by the iPad bundle. A user agent can report MacIntel with a trackpad.
declare const __FAIREDIT_IPAD__: boolean
export const ipad = typeof __FAIREDIT_IPAD__ !== 'undefined' && __FAIREDIT_IPAD__
export const shortcutLabel = (label: string) => (ipad ? label.replace(/^Ctrl\+/, 'Cmd+') : label)

const keys = [
  ['Escape', 'Esc'],
  ['Tab', 'Tab'],
  ['Outdent', '⇤'],
  ['ArrowLeft', '←'],
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
  ['ArrowRight', '→'],
  ['Undo', 'Undo'],
  ['Redo', 'Redo'],
  ['Control', 'Ctrl'],
  ['Interrupt', '^C'],
  ['End of input', '^D'],
  ['Clear', '^L'],
  ['Hide keyboard', 'Done'],
] as const
export type PadKey = (typeof keys)[number][0]

export function terminalKey(key: PadKey, application: boolean) {
  const arrows = { ArrowLeft: 'D', ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C' }
  switch (key) {
    case 'Escape':
      return '\x1b'
    case 'Tab':
      return '\t'
    case 'Outdent':
      return '\x1b[Z'
    case 'Interrupt':
      return '\x03'
    case 'End of input':
      return '\x04'
    case 'Clear':
      return '\x0c'
    case 'ArrowLeft':
    case 'ArrowUp':
    case 'ArrowDown':
    case 'ArrowRight':
      return '\x1b' + (application ? 'O' : '[') + arrows[key]
    default:
      return ''
  }
}

export function controlCharacter(key: string) {
  if (key === '?') return '\x7f'
  if (key === ' ') return '\0'
  if (!/^[a-zA-Z@\[\\\]^_]$/.test(key)) return ''
  return String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31)
}

function configureInput(input: HTMLInputElement | HTMLTextAreaElement) {
  input.autocapitalize = 'off'
  input.setAttribute('autocorrect', 'off')
  input.spellcheck = false
}

// A stationary single touch invokes the same menu as a secondary trackpad click.
// Don't steal text selection, scrolling, pencil input or normal tap-to-open.
function longPress() {
  let touch: PointerEvent | undefined
  let timer = 0
  let suppress: Element | undefined
  function cancel() {
    clearTimeout(timer)
    touch = undefined
  }
  document.addEventListener(
    'pointerdown',
    (e) => {
      cancel()
      suppress = undefined
      if (!e.isPrimary || e.pointerType !== 'touch' || !(e.target instanceof Element)) return
      const row = e.target.closest('.treeRow, #root-row, .tab[role=tab], #rail-term')
      if (!row || row.matches(':disabled') || e.target.closest('.tab button')) return
      touch = e
      timer = window.setTimeout(() => {
        if (!row.isConnected) return
        suppress = row
        row.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: e.clientX,
            clientY: e.clientY,
          }),
        )
      }, 500)
    },
    true,
  )
  document.addEventListener(
    'pointermove',
    (e) => {
      if (touch && Math.hypot(e.clientX - touch.clientX, e.clientY - touch.clientY) > 9) cancel()
    },
    true,
  )
  document.addEventListener('contextmenu', cancel, true)
  document.addEventListener('pointerup', cancel, true)
  document.addEventListener('pointercancel', cancel, true)
  document.addEventListener(
    'click',
    (e) => {
      if (suppress && suppress.contains(e.target as Node)) {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      suppress = undefined
    },
    true,
  )
}

export function installKeyboard(send: (key: PadKey) => void, control: (text: string) => void) {
  document.documentElement.dataset.ipad = ''
  for (const input of document.querySelectorAll('input')) configureInput(input)
  for (const label of document.querySelectorAll('kbd'))
    label.textContent = shortcutLabel(label.textContent ?? '')
  for (const node of document.querySelectorAll<HTMLElement>('[title*="Ctrl+"]')) {
    node.title = node.title.replaceAll('Ctrl+', 'Cmd+')
    if (node.hasAttribute('aria-label')) node.setAttribute('aria-label', node.title)
  }
  longPress()

  const bar = document.createElement('div')
  bar.id = 'pad-keys'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Keyboard shortcuts')
  bar.hidden = true
  document.querySelector('#root > footer')!.after(bar)
  let composing = false
  let armed = false
  let input: HTMLTextAreaElement | undefined
  const buttons = new Map<PadKey, HTMLButtonElement>()
  function arm(on: boolean) {
    armed = on
    buttons.get('Control')!.setAttribute('aria-pressed', String(on))
  }
  for (const [key, label] of keys) {
    const button = document.createElement('button')
    button.textContent = label
    button.type = 'button'
    button.tabIndex = -1
    button.setAttribute('aria-label', key)
    button.onpointerdown = (e) => e.preventDefault()
    button.onmousedown = (e) => e.preventDefault()
    button.onclick = () => {
      if (!input || input !== document.activeElement) return
      if (key === 'Hide keyboard') return input.blur()
      if (composing) return
      if (key === 'Control') return arm(!armed)
      arm(false)
      send(key)
    }
    buttons.set(key, button)
    bar.append(button)
  }

  function focus() {
    const target = document.activeElement
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) configureInput(target)
    if (target === input) return
    input = undefined
    arm(false)
    composing = false
    bar.hidden = true
    if (!(target instanceof HTMLTextAreaElement)) return
    const terminal = target.matches('.terminal-host .xterm-helper-textarea')
    if (!terminal && !target.matches('#editor .inputarea')) return
    input = target
    for (const key of ['Control', 'Interrupt', 'End of input', 'Clear'] as const)
      buttons.get(key)!.hidden = !terminal
    buttons.get('Undo')!.hidden = buttons.get('Redo')!.hidden = terminal
    bar.hidden = false
  }
  document.addEventListener('focusin', focus)
  document.addEventListener('focusout', () => queueMicrotask(focus))
  document.addEventListener(
    'compositionstart',
    () => {
      composing = true
      arm(false)
    },
    true,
  )
  document.addEventListener(
    'compositionend',
    () => {
      composing = false
    },
    true,
  )
  window.addEventListener('blur', () => arm(false))

  // A one-shot Ctrl applies only to the focused terminal and one ASCII key.
  // Leave marked text and normal composition to WebKit and xterm.
  function modified(event: InputEvent | KeyboardEvent, text: string) {
    if (!armed || composing || event.isComposing || event.target !== input || !event.cancelable) return
    const value = controlCharacter(text)
    arm(false)
    if (!value) return
    event.preventDefault()
    event.stopImmediatePropagation()
    control(value)
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.metaKey && !e.altKey && e.key.length === 1) modified(e, e.key)
    },
    true,
  )
  document.addEventListener(
    'beforeinput',
    (e) => {
      if (e.inputType === 'insertText' && e.data) modified(e, e.data)
    },
    true,
  )
}
