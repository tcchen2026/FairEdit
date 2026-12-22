import { Channel, invoke } from '@tauri-apps/api/core'

// Native code always acts on the calling window. There is no target label.
const control = (action: string, title?: string) => invoke<void>('window_action', { action, title })

export const win = {
  ready(onClose: () => void) {
    const close = new Channel<void>()
    close.onmessage = onClose
    return invoke<void>('window_ready', { close })
  },
  create: () => invoke<void>('new_window'),
  destroy: () => control('destroy'),
  keep: () => control('keep'),
  minimize: () => control('minimize'),
  toggleMaximize: () => control('maximize'),
  drag: () => control('drag'),
  setTitle: (title: string) => control('title', title),
}
