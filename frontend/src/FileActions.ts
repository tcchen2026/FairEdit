import { ipad } from './ipad'
import {
  disconnected,
  Entry,
  join,
  nameOf,
  parentOf,
  rpc,
  sizeLabel,
  startTransfer,
  Direction,
  Workspace,
} from './client'
import { byId, label, promptUser, report } from './dom'
import type { Item } from './Menu'
import type { Tabs } from './Tabs'

type Inspection = { dir: boolean; version: string; count: number }

function childName(value: string) {
  if (!value || value === '.' || value === '..' || value.includes('/')) {
    throw new Error('Enter a single file or folder name.')
  }
  return value
}

export class FileActions {
  busy = false

  constructor(
    private tabs: Tabs,
    private current: () => Workspace | undefined,
    private changed: () => void,
  ) {}

  items(path: string, entry?: Entry): Item[] {
    const parent = entry && !entry.dir ? parentOf(path) : path
    const ok = !disconnected() && !this.busy
    const transfer = this.transferItems(parent, entry && !entry.dir ? path : undefined)
    if (this.current()?.only) return transfer
    const items: Item[] = [
      ['New File…', () => this.create(false, parent), '', ok],
      ['New Folder…', () => this.create(true, parent), '', ok],
    ]
    if (entry)
      items.push(
        ['Rename…', () => this.rename(path, false), 'F2', ok],
        ['Move…', () => this.rename(path, true), '', ok],
        ['Delete…', () => this.remove(path), 'Delete', ok],
      )
    return [...items, ...transfer]
  }

  transferItems(parent: string, file?: string): Item[] {
    const ws = this.current()
    if (ipad || !ws?.remote) return []
    const available = !disconnected() && !this.busy
    const items: Item[] = []
    if (!ws.only) items.push(['Upload File Here…', () => this.transfer('upload', parent), '', available])
    if (file) items.push(['Download File As…', () => this.transfer('download', file), '', available])
    return items
  }

  private transfer(direction: Direction, path: string) {
    return this.run(async () => {
      const sending = direction === 'upload'
      const view = byId('transfer-progress')
      const cancel = byId<HTMLButtonElement>('cancel-transfer')
      const name = byId('transfer-name')
      const amount = byId('transfer-amount')
      const bar = byId<HTMLProgressElement>('transfer-bar')
      if (!sending && this.tabs.under(path).some((d) => d.modified || d.saving)) {
        throw new Error('Save the file before downloading your edits.')
      }
      name.textContent =
        (sending ? 'Upload to ' : 'Download ') +
        label(path === '.' ? this.current()?.name || 'workspace' : path)
      name.title = name.textContent
      amount.textContent = 'Choose a local file…'
      bar.removeAttribute('value')
      cancel.disabled = false
      view.hidden = false
      let finished = false
      const job = startTransfer(direction, path, ({ done, total }) => {
        if (finished || cancel.disabled) return
        bar.value = total ? done / total : 1
        cancel.disabled = done === total
        amount.textContent =
          sizeLabel(done) + ' of ' + sizeLabel(total) + (done === total ? ' · Finishing…' : '')
      })
      cancel.onclick = () => {
        cancel.disabled = true
        amount.textContent = 'Cancelling…'
        void job.cancel().catch(report)
      }
      try {
        if (await job.result) {
          if (sending) this.changed()
          report(sending ? 'Upload complete.' : 'Download complete.')
        }
      } finally {
        finished = true
        cancel.onclick = null
        view.hidden = true
      }
    })
  }

  private async run(work: () => Promise<void>) {
    if (this.busy || disconnected()) return
    this.busy = true
    try {
      await work()
    } catch (e) {
      report(e)
    } finally {
      this.busy = false
    }
  }

  create(folder = false, parent = '.') {
    return this.run(async () => {
      const name = await promptUser(
        folder ? 'New Folder' : 'New File',
        parent === '.'
          ? 'Enter a name or relative path inside the workspace.'
          : 'Create inside ' + label(parent),
        'Create',
        '',
      )
      if (!name) return
      const path = join(parent, name)
      await rpc(folder ? 'mkdir' : 'create', { path })
      this.changed()
      if (!folder) await this.tabs.open(path, { keep: true })
    })
  }

  rename(path: string, move: boolean) {
    return this.run(async () => {
      const current = await rpc<Inspection>('inspectEntry', { path })
      const input = await promptUser(
        move ? 'Move to…' : 'Rename',
        move ? 'Enter the new path relative to the workspace, including the name.' : label(path),
        move ? 'Move' : 'Rename',
        move ? path : nameOf(path),
      )
      if (!input) return
      const to = move ? input : join(parentOf(path), childName(input))
      if (to === path) return
      if (this.tabs.saving) throw new Error('Wait for saving to finish.')
      if (this.tabs.under(to).length) throw new Error('Close the destination tab before moving this item.')
      const result = await rpc<Inspection>('rename', { path, to, version: current.version })
      this.tabs.moved(path, to, current.version, result.version)
      this.changed()
    })
  }

  remove(path: string) {
    return this.run(async () => {
      const check = () => {
        if (this.tabs.under(path).some((d) => d.modified || d.saving))
          throw new Error('Save or close the edited files before deleting this selection.')
      }
      check()
      const current = await rpc<Inspection>('inspectEntry', { path, kind: 'delete' })
      const details = current.count > 1 ? ' and all ' + (current.count - 1) + ' enclosed items' : ''
      const confirmed = await promptUser(
        current.dir ? 'Delete Folder?' : 'Delete File?',
        'Permanently delete “' + label(path) + '”' + details + '? This cannot be undone.',
        'Delete',
      )
      if (confirmed === null) return
      check()
      try {
        await rpc('delete', { path, version: current.version })
        this.tabs.deleted(path)
      } finally {
        this.changed()
      }
    })
  }
}
