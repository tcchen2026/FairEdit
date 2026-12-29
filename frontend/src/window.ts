import { Channel, invoke } from '@tauri-apps/api/core'
import type { Port } from './client'

// Native code always acts on the calling window. There is no target label.
const control = (action: string, title?: string) => invoke<void>('window_action', { action, title })
type Notice =
  | { action: 'close' }
  | { action: 'openFile'; root: string; file: string }
  | { action: 'selectSession'; session: number }
  | { action: 'ports'; ports: Port[] }

export const win = {
  ready(
    onClose: () => void,
    onFile: (root: string, file: string) => void,
    onPorts: (ports: Port[]) => void,
    onSession: (session: number) => void,
  ) {
    const notices = new Channel<Notice>()
    notices.onmessage = (msg) => {
      if (msg.action === 'close') onClose()
      else if (msg.action === 'ports') onPorts(msg.ports)
      else if (msg.action === 'selectSession') onSession(msg.session)
      else onFile(msg.root, msg.file)
    }
    return invoke<void>('window_ready', { notices })
  },
  create: () => invoke<void>('new_window'),
  createSSH: (selection?: number) => invoke<void>('new_window', { ssh: true, selection }),
  destroy: () => control('destroy'),
  keep: () => control('keep'),
  minimize: () => control('minimize'),
  toggleMaximize: () => control('maximize'),
  drag: () => control('drag'),
  setTitle: (title: string) => control('title', title),
}
