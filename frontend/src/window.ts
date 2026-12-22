import { Channel, invoke } from '@tauri-apps/api/core'

// Native code always acts on the calling window. There is no target label.
const control = (action: string, title?: string) => invoke<void>('window_action', { action, title })
type Notice = { action: 'close' } | { action: 'openFile'; root: string; file: string }

export const win = {
  ready(onClose: () => void, onFile: (root: string, file: string) => void) {
    const notices = new Channel<Notice>()
    notices.onmessage = (msg) => {
      if (msg.action === 'close') onClose()
      else onFile(msg.root, msg.file)
    }
    return invoke<void>('window_ready', { notices })
  },
  create: () => invoke<void>('new_window'),
  destroy: () => control('destroy'),
  keep: () => control('keep'),
  minimize: () => control('minimize'),
  toggleMaximize: () => control('maximize'),
  drag: () => control('drag'),
  setTitle: (title: string) => control('title', title),
}
