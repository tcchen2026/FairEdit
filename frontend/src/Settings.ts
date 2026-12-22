import { invoke } from '@tauri-apps/api/core'
import type { Workspace } from './client'
import { action, byId, element, label, report } from './dom'
import { themes, type Theme } from './theme'

type Scope = 'user' | 'remote' | 'workspace'
export type Values = {
  'workbench.colorTheme'?: Theme
  'editor.fontSize'?: number
  'editor.tabSize'?: number
  'editor.wordWrap'?: 'on' | 'off'
  'terminal.integrated.fontSize'?: number
  'search.maxFileSize'?: number
}
type Key = keyof Values
type Layer = { version?: string; values: Values; path: string; readonly: boolean }
type Field = {
  key: Key
  name: string
  description: string
  options: readonly (string | number)[]
  fallback: string | number
}

const names = { user: 'User', remote: 'Remote', workspace: 'Workspace' }
const mib = 1 << 20
const fonts = Array.from({ length: 21 }, (_, i) => i + 10)
const fields: Field[] = [
  {
    key: 'workbench.colorTheme',
    name: 'Color theme',
    description: 'Colors for the editor, sidebar and terminal.',
    options: themes,
    fallback: 'Graphite',
  },
  {
    key: 'editor.fontSize',
    name: 'Editor font size',
    description: 'Also applies to the large file and hex views.',
    options: fonts,
    fallback: 14,
  },
  {
    key: 'editor.tabSize',
    name: 'Tab size',
    description: 'Override automatic indentation detection.',
    options: Array.from({ length: 16 }, (_, i) => i + 1),
    fallback: 'Auto',
  },
  {
    key: 'editor.wordWrap',
    name: 'Word wrap',
    description: 'Wrap Markdown by default. On and Off apply to all text editors.',
    options: ['on', 'off'],
    fallback: 'By file type',
  },
  {
    key: 'terminal.integrated.fontSize',
    name: 'Terminal font size',
    description: 'Resize terminal text independently.',
    options: fonts,
    fallback: 14,
  },
  {
    key: 'search.maxFileSize',
    name: 'Search file size limit',
    description: 'Skip larger files during content search.',
    options: Array.from({ length: 32 }, (_, i) => (i + 1) * mib),
    fallback: 32 * mib,
  },
]

function display(key: Key, value: number | string) {
  if (key === 'search.maxFileSize' && typeof value === 'number')
    return value % mib ? value + ' B' : value / mib + ' MiB'
  if (key.endsWith('fontSize')) return value + ' px'
  if (value === 'on' || value === 'off') return value === 'on' ? 'On' : 'Off'
  return String(value)
}

export class Settings {
  private dialog = byId<HTMLDialogElement>('settings-dialog')
  private scope: Scope = 'user'
  private layers = new Map<Scope, Layer>()
  private errors = new Map<Scope, string>()
  private generation = 0
  private workspace?: Workspace
  private draft: Values = {}
  private loading = false
  private saving = false
  private previous?: Values

  constructor(
    private apply: (values: Values) => void,
    private defaultTheme: Theme,
  ) {
    action('open-settings', () => this.show())
    action('settings-close', () => this.dialog.close())
    action('settings-cancel', () => this.dialog.close())
    action('settings-save', () => this.save())
    action('settings-reload', () => this.load())
    action('settings-reset', () => {
      this.draft = {}
      this.draw()
    })
    this.dialog.oncancel = (e) => {
      if (this.saving) e.preventDefault()
    }
  }

  private get scopes() {
    const scopes: Scope[] = ['user']
    if (this.workspace?.remote) scopes.push('remote')
    if (this.workspace && !this.workspace.only) scopes.push('workspace')
    return scopes
  }

  reset(workspace?: Workspace, restoring = false) {
    this.workspace = workspace
    this.scope = workspace?.remote ? 'remote' : 'user'
    if (!restoring) {
      this.layers.delete('workspace')
      this.layers.delete('remote')
      this.update()
    }
    void this.load()
  }

  private update() {
    const values: Values = {}
    for (const scope of this.scopes) Object.assign(values, this.layers.get(scope)?.values)
    if (!this.previous || fields.some(({ key }) => this.previous?.[key] !== values[key])) {
      this.previous = values
      this.apply(values)
    }
  }

  private async load() {
    const generation = ++this.generation
    const session = this.workspace?.session
    this.loading = true
    this.errors.clear()
    if (this.dialog.open) this.draw()
    await Promise.all(
      this.scopes.map(async (scope) => {
        try {
          const layer = await invoke<Layer>('settings', { scope, session })
          if (generation !== this.generation) return
          if (!layer?.values) throw new Error('Settings unavailable.')
          this.layers.set(scope, layer)
        } catch (error) {
          if (generation === this.generation) {
            this.layers.delete(scope)
            this.errors.set(scope, label(String(error)))
          }
        }
      }),
    )
    if (generation !== this.generation) return
    this.loading = false
    this.update()
    if (this.dialog.open) this.choose(this.scope)
  }

  show() {
    if (document.querySelector('dialog[open]')) return
    this.dialog.showModal()
    void this.load()
  }

  private choose(scope: Scope) {
    this.scope = scope
    this.draft = { ...this.layers.get(scope)?.values }
    this.draw()
  }

  private inherited(field: Field) {
    let source = 'Default'
    let value = field.key === 'workbench.colorTheme' ? this.defaultTheme : field.fallback
    for (const scope of this.scopes) {
      if (scope === this.scope) break
      const inherited = this.layers.get(scope)?.values[field.key]
      if (inherited !== undefined) {
        source = names[scope]
        value = inherited
      }
    }
    return source + ' · ' + display(field.key, value)
  }

  private row(field: Field, readonly: boolean) {
    const { key, name, description, options } = field
    const row = element('label', 'setting-row')
    const title = element('span')
    title.append(element('strong', '', name), element('small', '', description))
    const select = element('select')
    select.name = key
    select.title = key
    select.setAttribute('aria-label', name)
    select.disabled = readonly
    select.add(new Option(this.inherited(field), ''))
    const current = this.draft[key]
    const available = [...options]
    if (current !== undefined && !available.includes(current)) available.push(current)
    for (const value of available) select.add(new Option(display(key, value), String(value)))
    select.value = current === undefined ? '' : String(current)
    row.classList.toggle('overridden', current !== undefined)
    select.onchange = () => {
      if (!select.value) delete this.draft[key]
      else
        Object.assign(this.draft, {
          [key]: typeof options[0] === 'number' ? Number(select.value) : select.value,
        })
      row.classList.toggle('overridden', !!select.value)
      this.controls()
    }
    row.append(title, select)
    return row
  }

  private controls() {
    const layer = this.layers.get(this.scope)
    const locked = this.loading || this.saving || !layer || layer.readonly
    const changed = fields.some(({ key }) => this.draft[key] !== layer?.values[key])
    const button = (id: string) => byId<HTMLButtonElement>('settings-' + id)
    for (const tab of byId('settings-scopes').querySelectorAll('button'))
      tab.disabled = this.saving || (!locked && changed)
    button('close').disabled = button('cancel').disabled = this.saving
    button('reload').disabled = this.loading || this.saving
    button('save').disabled = locked || !changed
    button('save').textContent = this.saving ? 'Saving…' : 'Save'
    button('reset').disabled = locked || !Object.keys(this.draft).length
    if (!this.saving) byId('settings-error').hidden = true
  }

  private draw() {
    const tabs = byId('settings-scopes')
    tabs.replaceChildren()
    for (const scope of this.scopes) {
      const title =
        scope === 'remote' ? this.workspace?.remote : scope === 'workspace' ? this.workspace?.name : ''
      const tab = element('button', '', names[scope] + (title ? ' · ' + label(title) : ''))
      tab.dataset.scope = scope
      tab.setAttribute('aria-pressed', String(scope === this.scope))
      tab.onclick = () => this.choose(scope)
      tabs.append(tab)
    }
    const layer = this.layers.get(this.scope)
    const path = byId('settings-path')
    const body = byId('settings-fields')
    path.title = path.textContent = this.loading
      ? 'Loading settings…'
      : layer
        ? label(layer.path)
        : 'Settings unavailable'
    body.replaceChildren()
    if (!this.loading && layer) {
      if (layer.readonly)
        body.append(element('div', 'settings-note', 'Open a local window to change User settings.'))
      for (const field of fields) body.append(this.row(field, layer.readonly || this.saving))
    } else if (!this.loading) {
      body.append(element('div', 'settings-note', this.errors.get(this.scope) ?? 'Reload to try again.'))
    }
    this.controls()
  }

  // Preserve the local palette shortcut. In an SSH window it is a temporary
  // preview until the user explicitly saves a Remote or Workspace setting.
  async setLocalTheme(theme: Theme) {
    const scope = this.layers.get('workspace')?.values['workbench.colorTheme'] ? 'workspace' : 'user'
    const layer = this.layers.get(scope)
    if (this.workspace?.remote || layer?.readonly) return
    if (!layer?.version || this.loading || this.saving) {
      report('Theme changed for this window. Use Settings to save it.')
      return
    }
    try {
      await this.write(scope, layer, { ...layer.values, 'workbench.colorTheme': theme })
    } catch (error) {
      report(error)
    }
  }

  private async write(scope: Scope, layer: Layer, values: Values) {
    const generation = this.generation
    const saved = await invoke<Layer>('settings', {
      scope,
      session: this.workspace?.session,
      change: { version: layer.version, values },
    })
    if (generation !== this.generation) return
    this.layers.set(scope, saved)
    this.update()
  }

  private async save() {
    const layer = this.layers.get(this.scope)
    if (!layer?.version || layer.readonly || this.loading || this.saving) return
    const generation = this.generation
    this.saving = true
    this.draw()
    try {
      await this.write(this.scope, layer, this.draft)
      if (generation === this.generation) this.dialog.close()
    } catch (e) {
      if (generation !== this.generation) return
      if (!this.dialog.open) return report(e)
      this.saving = false
      this.draw()
      const error = byId('settings-error')
      error.textContent = label(String(e))
      error.hidden = false
    } finally {
      this.saving = false
    }
  }
}
