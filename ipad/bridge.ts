// Vite substitutes this module for the desktop IPC import only in the iPad bundle.
// One page belongs to one native account. It cannot name an endpoint or a local file.
import type { Recent, Workspace } from '../frontend/src/client'

type Message = { event: string; data: unknown }
type Request = Record<string, unknown>
type Surface = Window & {
  webkit: { messageHandlers: { fairEdit: { postMessage(text: string): Promise<string> } } }
}

let next = 1
export class Channel<T> {
  readonly id = next++
  onmessage: (value: T) => void = () => {}
  toJSON() {
    return this.id
  }
}

const channels = new Map<number, Channel<Message>>()
let home: number | undefined
let workspace: number | undefined
let pending: number | undefined
let place: Recent | undefined
let entries: Recent[] = []
let session = 0

function drop(id?: number) {
  if (id !== undefined) channels.delete(id)
}

function remember(entry: Recent) {
  entries = [entry, ...entries.filter((e) => e.root !== entry.root || e.file !== entry.file)].slice(0, 40)
}

function opened(info: Workspace, id: number) {
  drop(workspace)
  drop(home)
  home = undefined
  workspace = id
  session = info.session
  place = { root: info.root, host: info.remote!, single: !!info.only, file: info.only || null }
  remember(place)
}

function receive(text: string) {
  const { channel, message }: { channel: number; message: Message } = JSON.parse(text)
  const events = channels.get(channel)
  if (message.event === 'disconnected') drop(channel)
  events?.onmessage(message)
}

Object.defineProperty(window, 'fairEdit', {
  value: Object.freeze({
    receive,
    foreground(active: boolean) {
      window.dispatchEvent(new CustomEvent('fair-foreground', { detail: active }))
    },
    keyboard(visible: boolean) {
      document.documentElement.toggleAttribute('data-keyboard', visible)
    },
    shortcut(key: string, shiftKey: boolean) {
      const element = document.activeElement ?? document.body
      element.dispatchEvent(
        new KeyboardEvent('keydown', { key, shiftKey, metaKey: true, bubbles: true, cancelable: true }),
      )
    },
  }),
})

async function native(command: string, data: Request = {}) {
  const handler = (window as unknown as Surface).webkit.messageHandlers.fairEdit
  const text = await handler.postMessage(
    command === 'ready' || command === 'leave' ? command : JSON.stringify({ command, data }),
  )
  const reply = JSON.parse(text)
  // Preserve exact disconnect messages for the shared session-moved policy.
  if (typeof reply.error === 'string') throw reply.error
  return reply.ok
}

async function call(command: string, data: Request) {
  switch (command) {
    case 'window_ready':
      return native('ready')
    case 'window_action':
      if (data.action === 'destroy') return native('leave')
      return
    case 'paste':
      return false
    case 'recent_entries':
      return { entries, machines: [] }
    case 'forget_recent': {
      const item = data.item as Recent | undefined
      entries = item ? entries.filter((e) => e.root !== item.root || e.file !== item.file) : []
      return
    }
    case 'connect_host':
    case 'open_workspace': {
      const events = data.events as Channel<Message>
      channels.set(events.id, events)
      try {
        const response = await native(command, data)
        if (command === 'connect_host') {
          drop(home)
          home = events.id
        } else if (response?.pending) pending = events.id
        else if (response?.session) opened(response, events.id)
        else drop(events.id)
        return response
      } catch (error) {
        drop(events.id)
        throw error
      }
    }
    case 'finish_workspace': {
      const id = pending
      pending = undefined
      try {
        const response = await native(command, data)
        if (id !== undefined && response?.session) opened(response, id)
        return response
      } finally {
        if (id !== workspace) drop(id)
      }
    }
    case 'request': {
      const response = await native(command, data)
      if (place && data.session === session) {
        const { path } = data.args as { path?: string }
        if (data.op === 'open' && path && !place.single) remember({ ...place, file: path })
        if ((data.op === 'rename' || data.op === 'delete') && path)
          entries = entries.filter(
            (e) => e.root !== place?.root || !(e.file === path || e.file?.startsWith(path + '/')),
          )
      }
      return response
    }
    default:
      return native(command, data)
  }
}

export function invoke<T>(command: string, data: Request = {}): Promise<T> {
  return call(command, data)
}
