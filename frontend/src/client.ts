import { Channel, invoke } from '@tauri-apps/api/core'

export type Workspace = {
  root: string
  name: string
  session: number
  only: string
  remote?: string
  resumed?: boolean
  terminals?: TerminalView[]
  retention?: number
  serverVersion?: string
  clientVersion?: string
  serverNewer?: boolean
}
export type Endpoint = { host: string; path: string; focus?: string; file?: boolean }
export type Recent = { host: string | null; root: string; file: string | null; single: boolean }
export type TerminalView = { id: number; panel: boolean }
export type Selection = { path: string; picker?: number; file: boolean; focus?: string; session?: number }
export type SSHSession = {
  key: number
  root: string
  only: string
  remaining: number
  terminals: number
  current: boolean
}
export function sshSessions(picker?: number) {
  return invoke<{ sessions: SSHSession[]; partial: boolean }>(
    'ssh_sessions',
    picker ? { picker } : { session: active },
  )
}
export type RemotePage = Page & { dir: string; file?: string }

export function recentEntries() {
  return invoke<{ entries: Recent[]; machines: string[] }>('recent_entries')
}
export function forgetRecent(item?: Recent) {
  return invoke<void>('forget_recent', { item })
}
export function remotePicker<T = void>(
  picker: number,
  action: 'start' | 'list' | 'close',
  args: object = {},
) {
  return invoke<T>('remote_picker', { picker, action, args })
}
export function connectHost(picker: number, lost: (reason: string) => void) {
  const events = new Channel<Message>()
  events.onmessage = ({ event, data }) => {
    if (event === 'disconnected') lost(String(data))
  }
  return invoke<string>('connect_host', { picker, events })
}
export function connectionInfo() {
  return invoke<Endpoint | null>('connection_info')
}
export function switchWindow(endpoint?: Endpoint, install = false) {
  return invoke<boolean>('switch_window', {
    host: endpoint?.host,
    path: endpoint?.path,
    focus: endpoint?.focus,
    file: endpoint?.file,
    install,
  })
}
export interface FileInfo {
  mode: 'viewer' | 'hex' | 'editor'
  encoding: string
  reason: string
  bom: number
  text?: string
  size: string
  version: string
  readonly: boolean
  readOnlyReason?: string
  logHint?: boolean
  image?: string
  ending?: string
}
export interface Location {
  hex?: boolean
  length?: number
  columns?: number
  matched?: string
  line?: number
  column?: number
  offset?: number
}
export interface GitInfo {
  available: boolean
  head?: string
  historyKey?: string
  revision?: string
  detached?: boolean
  partial?: boolean
  files?: Record<string, string>
  symlinks?: string[]
}
export interface Entry {
  name: string
  dir?: boolean
  blocked?: boolean
  symlink?: boolean
}
export interface Page {
  entries: Entry[]
  cursor: string
  skipped: number
}
export interface Hit extends Location {
  path: string
  text?: string
}
export const nameOf = (path: string) => path.split('/').pop() || path
export const parentOf = (path: string) => (path.indexOf('/') < 0 ? '.' : path.slice(0, path.lastIndexOf('/')))
export const join = (dir: string, name: string) => (dir === '.' ? name : dir + '/' + name)
export function sizeLabel(size: number) {
  if (size < 1024) return size + ' B'
  const power = Math.min(5, Math.floor(Math.log(size) / Math.log(1024)))
  return (size / 1024 ** power).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][power]
}
let active = 0
let offline = false
export function disconnected() {
  return offline
}
type Message = { event: string; data: unknown }
const messages = new EventTarget()
export function listen<T>(event: string, fn: (data: T) => void) {
  const cb = (e: Event) => fn((e as CustomEvent).detail)
  messages.addEventListener(event, cb)
  return () => messages.removeEventListener(event, cb)
}
type OpenResult = Workspace | { open: string } | { focused: true } | null

export async function selectWorkspace(
  mode: 'file' | 'folder' | 'startup' | 'reconnect' | 'reclaim' | 'fresh' | 'recent' | 'choose',
  options: { recent?: Recent; choice?: Selection },
  leave: () => Promise<boolean>,
) {
  const events = new Channel<Message>()
  let generation: number | undefined
  let lost = ''
  events.onmessage = ({ event, data }) => {
    if (event === 'disconnected') lost = String(data) || 'Connection closed'
    if (generation !== active || offline) return
    if (lost) offline = true
    messages.dispatchEvent(new CustomEvent(event, { detail: data }))
  }
  let ws = await invoke<OpenResult | { pending: number }>('open_workspace', { mode, events, ...options })
  if (ws && 'pending' in ws) {
    const { pending } = ws
    const accept = await leave().catch((error) => {
      void invoke('finish_workspace', { pending, accept: false })
      throw error
    })
    // Block edits only for the final handoff, after the picker, connection
    // and close checks have completed.
    if (accept) document.body.inert = true
    try {
      ws = await invoke<OpenResult>('finish_workspace', { pending, accept })
    } finally {
      if (accept) document.body.inert = false
    }
  }
  if (ws && 'session' in ws) {
    offline = false
    generation = ws.session
    active = generation
    // An SSH transport can disconnect after native activation but before its
    // reply arrives. Let the caller install this workspace before suspending it.
    if (lost) setTimeout(() => events.onmessage({ event: 'disconnected', data: lost }), 0)
  }
  return ws
}
export type PortMode = 'L' | 'R'
export type Port = {
  id: number
  mode: PortMode
  host: number
  local: number
  open: boolean
  note: string
}
export type PortRequest =
  | { action: 'open'; mode: PortMode; host: number; local?: number }
  | { action: 'close' | 'visit'; id: number }
  | { action: 'pause' | 'resume' }
// Every reply replaces the whole list for this window.
export function changePorts(request: PortRequest) {
  return invoke<Port[]>('ports', { session: active, request })
}

export type Direction = 'upload' | 'download'
export type Progress = { done: number; total: number }
export function startTransfer(direction: Direction, path: string, update: (value: Progress) => void) {
  const session = active
  const progress = new Channel<Progress>()
  progress.onmessage = (msg) => {
    if (active === session) update(msg)
  }
  const result = invoke<boolean>('transfer', { session, direction, path, progress })
  return { result, cancel: () => invoke<void>('cancel_transfer', { session }) }
}

export async function rpc<T = void>(op: string, args: object = {}) {
  if (offline) throw new Error('SSH disconnected. Reconnect to continue.')
  const session = active
  const data = await invoke<T>('request', { session, op, args })
  if (session !== active) throw new Error('Workspace changed')
  return data
}
