import { invoke } from '@tauri-apps/api/core'
import { report } from './dom'

// Invoke only from a user-selected menu command. Clipboard access can show a
// native prompt. Recheck the destination after it resolves.
export async function pasteText(apply: (text: string) => void, shortcut: string) {
  try {
    if (await invoke<boolean>('paste')) return
    const text = await navigator.clipboard.readText()
    if (text) apply(text)
  } catch {
    report('Use ' + shortcut + ' to paste from the clipboard.')
  }
}

export async function copyText(text: string) {
  if (!text) return
  const copy = (event: ClipboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    event.clipboardData?.setData('text/plain', text)
  }
  document.addEventListener('copy', copy, true)
  try {
    if (document.execCommand('copy')) return
  } finally {
    document.removeEventListener('copy', copy, true)
  }
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    report('Could not copy the selection.')
  }
}
