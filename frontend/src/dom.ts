export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing view: ' + id)
  return element as T
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export function label(text: string) {
  return text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '�')
}

export function action(id: string, run: () => void) {
  byId(id).addEventListener('click', run)
}

export function splitter(id: string, start: () => (dx: number, dy: number) => void) {
  const node = byId(id)
  node.onpointerdown = (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    node.setPointerCapture(e.pointerId)
    const update = start()
    node.onpointermove = (move) => update(move.clientX - e.clientX, move.clientY - e.clientY)
    node.onlostpointercapture = () => (node.onpointermove = null)
  }
}

let timeout = 0
export function report(error: unknown) {
  byId('message').textContent = String(error)
  byId('toast').hidden = false
  clearTimeout(timeout)
  timeout = window.setTimeout(() => (byId('toast').hidden = true), 6400)
}

export async function promptUser(
  title: string,
  body: string,
  ok: string,
  initial?: string,
): Promise<string | null> {
  const dialog = byId<HTMLDialogElement>('dialog')
  if (dialog.open) return null
  const input = byId<HTMLInputElement>('filename')
  input.hidden = initial === undefined
  input.value = initial ?? ''
  input.required = !input.hidden
  byId('prompt-title').textContent = title
  byId('prompt-body').textContent = body
  byId('prompt-confirm').textContent = ok
  dialog.showModal()
  if (!input.hidden) {
    input.focus()
    input.select()
  } else byId('prompt-cancel').focus()
  return new Promise((resolve) => {
    // Release the action before another key press can start a new prompt.
    const finish = (event: Event, result: string | null) => {
      event.preventDefault()
      dialog.close()
      resolve(result)
    }
    dialog.onsubmit = (event) => finish(event, input.value)
    dialog.oncancel = (event) => finish(event, null)
    byId('prompt-cancel').onclick = (event) => finish(event, null)
  })
}
