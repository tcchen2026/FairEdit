// Browser-level interaction checks for the native DOM shell. The Tauri
// boundary is mocked and no local or remote workspace is touched.
import { createServer } from 'vite'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import path from 'node:path'
import { checkReader } from './reader.mjs'
import { checkSessions, checkTerminalPaths } from './sessions.mjs'

const server = await createServer({
  root: 'frontend',
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
})
await server.listen()
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: true,
})
const errors = []
let page
async function capture(name) {
  if (process.env.SCREENSHOTS)
    await page.screenshot({ path: path.join(process.env.SCREENSHOTS, name + '.png') })
}

async function open(remote, platform = 'Linux x86_64') {
  if (page) await page.close()
  page = await browser.newPage({ viewport: { width: 1150, height: 720 } })
  page.setDefaultTimeout(7000)
  page.on('pageerror', (error) => {
    // Switching models within Monaco's highlight delay cancels its pending promise.
    if (error.name === 'Canceled' && error.stack?.includes('Delayer.cancel')) return
    errors.push(error.message)
    console.error(error)
  })
  await page.addInitScript(
    ({ remote, platform }) => {
      Object.defineProperty(navigator, 'platform', { value: platform })
      let serial = 0
      let shell = 0
      let retention = 28800
      const sequences = new Map()
      window.pty = (id, text) => {
        const sequence = (sequences.get(id) || 0) + text.length
        sequences.set(id, sequence)
        window.emit('terminal', { id, sequence, chunk: btoa(text), truncated: false })
      }
      window.calls = []
      const host = 'rpi'
      const home = '/home/pi'
      const workspace = home + '/projects'
      const recent = (root, file = null, host = null, single = false) => ({ root, file, host, single })
      let history = [
        recent('/work/fairedit'),
        recent(workspace, null, host),
        recent('/home/dev/notes'),
        recent(workspace, 'src/index.ts', host),
        recent('/work/fairedit', 'README.md'),
        recent('/home/dev', 'draft.txt', null, true),
      ].filter((r) => !remote || r.host === host)
      if (remote) history.push(recent(home, 'notes.txt', host, true))
      const dir = (name) => ({ name, dir: true })
      const file = (name) => ({ name })
      const link = (name) => ({ name, symlink: true, blocked: true })
      const rootEntries = [
        dir('Documents'),
        dir('Downloads'),
        dir('projects'),
        dir('work'),
        link('latest'),
        file('README.md'),
        file('notes.txt'),
      ]
      const workEntries = [
        dir('src'),
        file('index.ts'),
        link('latest'),
        file('Read me.md'),
        { name: 'pipe', blocked: true },
      ]
      window.addFiles = (names) => workEntries.push(...names.map(file))
      window.insertSibling = () => workEntries.unshift(dir('another'))
      window.preferences = {
        user: {
          version: 'a'.repeat(64),
          values: { 'editor.fontSize': 14, 'workbench.colorTheme': 'Graphite' },
        },
        remote: { version: 'b'.repeat(64), values: { 'editor.tabSize': 2, 'search.maxFileSize': 8388608 } },
        workspace: { version: 'new', values: {} },
      }
      let current = ''
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: () => ++serial,
        unregisterCallback: () => {},
        invoke: async (cmd, a = {}) => {
          window.calls.push({ cmd, args: a })
          if (cmd === 'connection_info') return remote ? { host, path: '' } : null
          if (cmd === 'ssh_sessions') {
            if (!remote || (!a.picker && !a.session)) throw new Error('No SSH connection')
            return structuredClone({ sessions: window.sessions ?? [], partial: !!window.partial })
          }
          if (cmd === 'settings') {
            const scope = a.scope
            const readonly = !!remote && scope === 'user'
            if (scope !== 'user') assertActive()
            function assertActive() {
              if (!current || !a.session || (scope === 'remote' && !remote)) throw new Error('Inactive scope')
            }
            const info = window.preferences[scope]
            if (a.change) {
              if (readonly) throw new Error('Read only')
              if (info.version !== a.change.version) throw new Error('Settings changed on disk.')
              info.values = structuredClone(a.change.values)
              info.version = (info.version === 'c'.repeat(64) ? 'd' : 'c').repeat(64)
            }
            const key = remote ? 'home_pi_projects_6ffd9f18' : 'work_fairedit_20278925'
            const base = remote ? '~/.fairedit' : '/home/dev/.config/fairedit'
            const path =
              scope === 'workspace' ? base + '/workspaces/' + key + '/settings.json' : base + '/settings.json'
            return structuredClone({ ...info, path: readonly ? 'Local User settings' : path, readonly })
          }
          if (cmd === 'recent_entries') return { entries: history, machines: remote ? [] : [host, 'dev@lab'] }
          if (cmd === 'connect_host') {
            window.dropHost = () => a.events.onmessage({ event: 'disconnected', data: 'Connection closed' })
            return home
          }
          if (cmd === 'forget_recent') {
            history = history.filter((r) => a.item && JSON.stringify(r) !== JSON.stringify(a.item))
            return
          }
          if (cmd === 'remote_picker') {
            if (a.action !== 'list') return
            const { path, hidden, query, cursor } = a.args
            const dirPath = path.replace(/^~/, home).replace(/\/$/, '') || '/'
            if (dirPath === '/denied') throw new Error('Permission denied')
            const entries = dirPath === workspace ? workEntries : rootEntries
            return {
              dir: dirPath,
              entries: cursor
                ? [file('last.txt')]
                : [...entries, ...(hidden ? [file('.hidden')] : [])].filter((e) => e.name.startsWith(query)),
              cursor: !cursor && !query && dirPath === home ? '1' : '',
              skipped: 0,
            }
          }
          if (cmd === 'finish_workspace') {
            if (a.pending !== window.pending) throw new Error('Unexpected workspace selection.')
            window.pending = undefined
            return a.accept ? { focused: true } : null
          }
          if (cmd === 'open_workspace') {
            if (a.mode === 'startup' && !remote) return null
            if (window.folderResult === 'existing') return { focused: true }
            if (window.folderResult === 'new') return { pending: (window.pending = ++serial) }
            if (window.movedWhileAsleep && a.mode === 'reconnect') throw 'Session moved to another device.'
            const resumed = a.mode === 'reconnect' || a.mode === 'reclaim'
            if (!resumed) retention = 28800
            window.emit = (event, data) => a.events.onmessage({ event, data })
            const selected = a.choice?.path || a.recent?.root || workspace
            const only = a.choice?.file ? selected.split('/').at(-1) : a.recent?.single ? a.recent.file : ''
            current = a.choice?.file ? selected.slice(0, selected.lastIndexOf('/')) : selected
            return {
              root: current,
              name: current.split('/').pop(),
              only,
              session: ++serial,
              resumed,
              terminals: a.choice?.session || resumed ? window.terminals : undefined,
              retention: remote ? retention : undefined,
              remote: remote ? host : undefined,
              serverVersion: remote ? 'v2026.12.21-abcdef' : undefined,
              clientVersion: 'v2026.12.21-abcdef',
              serverNewer: false,
            }
          }
          if (cmd === 'ports') {
            const { action, id, mode, host, local } = a.request
            const list = (window.ports ??= [])
            if (action === 'open') {
              if (!remote || !a.session) throw new Error('Port forwarding needs an SSH host.')
              if (window.refusePort) throw new Error(window.refusePort)
              if (mode === 'L' || window.sharePort)
                list.push({ id: ++serial, mode, host, local: local ?? host, open: true, note: '' })
            }
            if (action === 'close')
              list.splice(
                list.findIndex((p) => p.id === id),
                1,
              )
            if (action === 'pause' || action === 'resume')
              for (const p of list) Object.assign(p, { open: action === 'resume', note: '' })
            return structuredClone(list)
          }
          if (cmd === 'window_ready') {
            window.notice = (msg) => a.notices.onmessage(msg)
            return
          }
          if (cmd === 'transfer') {
            a.progress.onmessage({ done: 262144, total: 1048576 })
            if (a.direction === 'download')
              return new Promise((resolve) => {
                window.finishTransfer = resolve
              })
            return true
          }
          if (cmd === 'cancel_transfer') {
            window.finishTransfer(false)
            return
          }
          if (cmd === 'request') {
            if (window.readerRequest && ['open', 'stat', 'read', 'findInFile'].includes(a.op))
              return window.readerRequest(a.op, a.args)
            if (a.op === 'updateRemoteService') {
              if (!remote) throw new Error('Local window cannot update a host')
              return true
            }
            if (a.op === 'setRetention') {
              if (window.refuseRetention) throw new Error('Retention unavailable')
              retention = a.args.retention
              return retention
            }
            if (a.op === 'termStart') {
              const id = ++shell
              // Intentionally send the greeting before the RPC resolves.
              window.pty(id, 'shell-' + id + ' ready\r\n')
              return { id, shell: '/bin/bash', sequence: 0 }
            }
            if (a.op === 'termResume') {
              const id = a.args.terminal
              if ((sequences.get(id) ?? 0) !== a.args.sequence) throw new Error('Invalid resume offset')
              window.pty(id, 'resumed-' + id + '\r\n')
              return { id, shell: '/bin/bash', sequence: sequences.get(id) }
            }
            if (a.op === 'list') {
              const prefix = a.args.path === '.' ? '' : a.args.path + '/'
              const entries = workEntries
                .filter((f) => f.name.startsWith(prefix) && !f.name.slice(prefix.length).includes('/'))
                .map((f) => ({ ...f, name: f.name.slice(prefix.length) }))
              return { entries, cursor: '', skipped: 0 }
            }
            if (a.op === 'inspectEntry') return { dir: a.args.path === 'src', count: 1, version: '1' }
            if (a.op === 'mkdir') workEntries.push(dir(a.args.path))
            if (a.op === 'create') workEntries.push(file(a.args.path))
            if (a.op === 'rename') {
              const f = workEntries.find((e) => e.name === a.args.path)
              f.name = a.args.to
              return { dir: !!f.dir, count: 1, version: '2' }
            }
            if (a.op === 'delete')
              workEntries.splice(
                workEntries.findIndex((e) => e.name === a.args.path),
                1,
              )
            if (a.op === 'watch') return []
            if (a.op === 'ports') {
              if (window.refusePorts) throw new Error(window.refusePorts)
              const listener = (port, address = '127.0.0.1', own = true) => ({ port, address, own })
              return {
                ports: [
                  listener(3000),
                  listener(3000, '::1'),
                  listener(5173, '::1'),
                  listener(8080, '0.0.0.0'),
                  listener(9100, '192.0.2.7'),
                  listener(22, '0.0.0.0', false),
                ],
                partial: false,
              }
            }
            if (a.op === 'git')
              return {
                available: true,
                head: 'main',
                historyKey: 'tip',
                revision: 'e'.repeat(40),
                detached: false,
                files: { latest: ' T', 'Read me.md': ' M', 'src/index.ts': 'MM', 'obsolete.txt': 'D ' },
                symlinks: ['latest'],
              }
            if (a.op === 'gitCommitFiles') {
              return {
                base: (2 * 1234577).toString(16).padEnd(40, '0'),
                message: 'Refresh the search cache after a save\n\nKeep <b>markup</b> inert.',
                files: { 'src/search.ts': 'M', 'src/workspace.ts': 'M', 'tests/fixtures.txt': 'A' },
                partial: false,
              }
            }
            if (a.op === 'gitDiff') {
              const before = { mode: '100644', size: '1290', format: 'UTF-8 LF' }
              const after = { mode: '100644', size: '1475', format: 'UTF-8 LF' }
              const none = { mode: '', size: '', format: '' }
              const standard = { before, after, added: 2, removed: 1, coarse: false, state: 'text', pages: 1 }
              return {
                items: a.args.paths.map((path) => {
                  if (path === 'tests/fixtures.txt')
                    return a.args.full
                      ? {
                          ...standard,
                          before: none,
                          pages: 2,
                          added: 410,
                          removed: 0,
                          hunks: [
                            { old: 1, new: 1, text: a.args.page === 2 ? '+Last page\n' : '+First page\n' },
                          ],
                        }
                      : { ...standard, before: none, state: 'deferred', pages: 0, added: 410, removed: 0 }
                  if (path === 'latest')
                    return {
                      ...standard,
                      after: { ...after, mode: '120000' },
                      added: 1,
                      hunks: [{ old: 1, new: 1, text: '-old.txt\n+target.txt\n\\\n' }],
                    }
                  if (path === 'obsolete.txt')
                    return {
                      ...standard,
                      after: none,
                      added: 0,
                      hunks: [{ old: 1, new: 1, text: '-Removed\n' }],
                    }
                  if (path === 'Read me.md')
                    return {
                      ...standard,
                      added: 1,
                      hunks: [{ old: 1, new: 1, text: ' # Guide\n-Old instructions\n+New instructions\n' }],
                    }
                  if (path === 'src/workspace.ts')
                    return {
                      ...standard,
                      added: 1,
                      removed: 0,
                      hunks: [
                        {
                          old: 93,
                          new: 93,
                          text: ' async function save(path: string) {\n   await write(path)\n+  search.invalidate(path)\n }\n',
                        },
                      ],
                    }
                  return {
                    ...standard,
                    hunks: [
                      {
                        old: 24,
                        new: 24,
                        text: ' export class SearchCache {\n   private skipped = new Set<string>()\n \n-  invalidate() { this.skipped.clear() }\n+  invalidate(path: string) {\n+    this.skipped.delete(path)\n+  }\n }\n',
                      },
                    ],
                    added: 3,
                  }
                }),
              }
            }
            if (a.op === 'gitHistory') {
              const start = Number(a.args.cursor)
              const items = Array.from({ length: 50 }, (_, i) => {
                const n = start + i
                const id = (v) => ((v + 1) * 1234577).toString(16).padEnd(40, '0')
                return {
                  id: id(n),
                  parents: [id(n + 1)],
                  author: 'Alex',
                  time: 1719970200 - n * 86400,
                  message:
                    [
                      'Refresh the search cache after a save\n\nKeep <b>markup</b> inert.',
                      'Document keyboard shortcuts',
                      'Read packed refs on demand',
                      'Skip unchanged files',
                      'Fix path separators on Windows',
                    ][n] ?? 'Update the editor layout ' + n,
                }
              })
              return {
                items,
                cursor: String(start + 50),
                upstream: 'origin/main',
                partial: false,
                states: 'UPU' + 'P'.repeat(start + 47),
              }
            }
            if (a.op === 'open' && a.args.path === 'error.ts') throw new Error('Cannot open test file')
            if (a.op === 'open' && a.args.path === 'late.ts')
              await new Promise((resolve) => (window.releaseOpen = resolve))
            if (a.op === 'save') {
              if (window.refuseSave) throw new Error('Cannot save test file')
              if (window.delaySave) await new Promise((resolve) => (window.commitSave = resolve))
              return { version: '1', size: String(a.args.text.length), ending: 'LF' }
            }
            if (a.op === 'open') {
              const text =
                a.args.path === 'Read me.md' || a.args.path === 'index.ts'
                  ? '// A long line that spans several rows when wrapped. '.repeat(6)
                  : 'const greeting = "hello"\n'
              return {
                mode: 'editor',
                text,
                size: String(text.length),
                version: '1',
                readonly: !remote && a.args.path === 'Read me.md',
                encoding: 'UTF-8',
                bom: 0,
                ending: 'LF',
              }
            }
            if (a.op === 'stat') return window.statFile?.(a.args.path) ?? { size: '25', version: '1' }
          }
          return null
        },
      }
    },
    { remote, platform },
  )
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port)
  await page.waitForSelector('#recent-start .recent-row')
  await page.evaluate(() => document.fonts.ready)
}

try {
  await open(false)
  await capture('welcome')
  await page.keyboard.press('Control+Shift+n')
  await page.waitForFunction(() => window.calls.some((c) => c.cmd === 'new_window'))
  await page.click('[data-menu="File"]')
  await page.locator('#popup').getByText('New Window').click()
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'new_window').length), 2)
  const palette = async (query = '') => {
    await page.keyboard.press('Control+Shift+p')
    await page.waitForSelector('#command-query:focus')
    if (query) await page.keyboard.type(query)
  }
  const activeCommand = () => page.textContent('#command-list [aria-selected=true] .command-name')
  await palette('Update remote service now')
  assert.equal(await page.isVisible('#command-empty'), true)
  await page.keyboard.press('Enter')
  assert.equal(await page.isVisible('#command-palette'), true)
  await page.fill('#command-query', 'Open')
  assert.equal(await activeCommand(), 'Open File…')
  await page.keyboard.press('ArrowDown')
  assert.equal(await activeCommand(), 'Open Folder…')
  await page.keyboard.press('ArrowUp')
  assert.equal(await activeCommand(), 'Open File…')
  await page.keyboard.press('Escape')
  await page.click('[data-menu="View"]')
  await page.locator('#popup').getByText('Command Palette…').click()
  await page.fill('#command-query', 'settings')
  await page.keyboard.press('Enter')
  await page.waitForSelector('#settings-dialog[open]')
  await page.keyboard.press('Escape')
  await page.keyboard.press('F1')
  await page.waitForSelector('#command-query:focus')
  await page.mouse.click(50, 500)
  assert.equal(await page.isVisible('#command-palette'), false)
  console.log('Local palette filters enabled commands, supports navigation and opens the next dialog')
  const setting = (name) => page.locator('#settings-fields select[name="' + name + '"]')
  const scope = (name) => page.locator('#settings-scopes [data-scope="' + name + '"]')
  const settingsClosed = () => page.waitForSelector('#settings-dialog', { state: 'hidden' })
  await page.keyboard.press('Control+,')
  await setting('editor.fontSize').waitFor()
  assert.equal(await page.locator('#settings-scopes button').count(), 1)
  assert.equal(await page.textContent('#settings-path'), '/home/dev/.config/fairedit/settings.json')
  assert.equal(await page.isDisabled('#settings-save'), true)
  await setting('workbench.colorTheme').selectOption('Mist')
  await page.click('#settings-save')
  await settingsClosed()
  assert.ok(await page.locator('#root.Mist').count())
  await page.click('#open-settings')
  await setting('editor.tabSize').selectOption('8')
  await page.evaluate(() => {
    window.preferences.user.version = 'e'.repeat(64)
  })
  await page.click('#settings-save')
  await page.waitForSelector('#settings-error')
  assert.ok((await page.textContent('#settings-error')).includes('changed on disk'))
  await page.click('#settings-reload')
  assert.equal(await setting('editor.tabSize').inputValue(), '')
  await page.click('#settings-cancel')
  await page.setViewportSize({ width: 760, height: 480 })
  await page.click('#open-settings')
  await setting('editor.fontSize').waitFor()
  const rect = await page.locator('#settings-save').boundingBox()
  assert.ok(rect.y + rect.height <= 480)
  const fieldArea = await page.locator('#settings-fields').boundingBox()
  const settingsActions = await page.locator('.settings-actions').boundingBox()
  assert.ok(fieldArea.y + fieldArea.height <= settingsActions.y + 1)
  await setting('search.maxFileSize').scrollIntoViewIfNeeded()
  const lastField = await setting('search.maxFileSize').boundingBox()
  assert.ok(lastField.y + lastField.height <= settingsActions.y + 1)
  await page.locator('#settings-fields').evaluate((fields) => {
    fields.scrollTop = 0
  })
  await capture('settings-small')
  await page.keyboard.press('Escape')
  await page.click('[data-menu="Theme"]')
  await page.locator('#popup').getByText('Graphite').click()
  await page.waitForFunction(() => window.preferences.user.values['workbench.colorTheme'] === 'Graphite')
  const layout = await page.locator('.welcome').evaluate((welcome) => ({
    first: welcome.querySelector('.start-actions').getBoundingClientRect().top,
    top: welcome.getBoundingClientRect().top,
    width: welcome.scrollWidth - welcome.clientWidth,
  }))
  assert.ok(layout.first >= layout.top && layout.width === 0, JSON.stringify(layout))
  await page.locator('#recent-start .recent-open').last().scrollIntoViewIfNeeded()
  await page.setViewportSize({ width: 1150, height: 720 })
  await page.keyboard.press('Control+r')
  await page.press('#recent-filter', 'ArrowDown')
  await page.keyboard.press('End')
  assert.equal(await page.evaluate(() => document.activeElement.title), '/home/dev/draft.txt')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowUp')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'recent-filter')
  await page.fill('#recent-filter', 'index.ts')
  assert.equal(await page.locator('#recent-items .recent-row').count(), 1)
  await page.click('#recent-items .recent-open')
  await page.waitForFunction(() => window.calls.some((c) => c.cmd === 'switch_window'))
  const ssh = await page.evaluate(() => window.calls.find((c) => c.cmd === 'switch_window').args)
  assert.equal(ssh.path, '/home/pi/projects')
  assert.equal(ssh.focus, 'src/index.ts')
  assert.equal(ssh.host, 'rpi')
  assert.equal(ssh.file, false)
  await page.click('#endpoint')
  await page.locator('#popup').getByText('Recent Machines').waitFor()
  await capture('machines')
  await page.locator('#popup').getByText('dev@lab').click()
  const machine = await page.evaluate(() => window.calls.findLast((c) => c.cmd === 'switch_window').args)
  assert.equal(machine.host, 'dev@lab')
  assert.equal(machine.path, '')
  assert.equal(machine.install, false)
  await page.click('#endpoint')
  await page.locator('#popup').getByText('Connect to SSH Host…').click()
  await page.locator('#ssh-recent .recent-machine').filter({ hasText: 'rpi' }).click()
  assert.equal(await page.inputValue('#ssh-host'), 'rpi')
  await page.waitForSelector('#ssh-recent .recent-row')
  await capture('connect')
  await page.click('#ssh-recent .recent-open')
  assert.equal(await page.inputValue('#ssh-path'), '/home/pi/projects')
  await page.click('#ssh-cancel')
  await page.click('#endpoint')
  await page.locator('#popup').getByText('Connect to SSH Host…').click()
  await page.fill('#ssh-path', '')
  await page.click('#ssh-connect')
  const browse = await page.evaluate(() => window.calls.findLast((c) => c.cmd === 'switch_window').args)
  assert.equal(browse.path, '')
  assert.equal(browse.host, 'rpi')
  assert.equal(browse.install, true)
  await page.click('#recent-start .forget')
  await page.waitForFunction(() => document.querySelectorAll('#recent-start .recent-row').length === 5)
  await page.keyboard.press('Control+r')
  await page.click('#clear-recent')
  await page.click('#prompt-confirm')
  await page.waitForSelector('#recent-items .recent-none')
  await open(false)
  await page.locator('#recent-start .recent-open').filter({ hasText: 'draft.txt' }).click()
  await page.locator('#tabs [title="draft.txt"]').waitFor()
  assert.ok(await page.isDisabled('#rail-term'))
  await page.click('#open-settings')
  assert.equal(await scope('workspace').count(), 0)
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.calls.some((c) => c.args.op === 'list')), false)
  await page.keyboard.press('Control+r')
  await page.fill('#recent-filter', 'README.md')
  await page.press('#recent-filter', 'Enter')
  await page.locator('#tabs [title="README.md"]').waitFor()
  await page.waitForSelector('#tree .treeRow')
  assert.equal(
    await page.evaluate(() => window.calls.findLast((c) => c.cmd === 'open_workspace').args.recent.root),
    '/work/fairedit',
  )
  await page.click('#open-settings')
  await scope('workspace').click()
  assert.equal(await scope('remote').count(), 0)
  assert.ok((await page.textContent('#settings-path')).endsWith('work_fairedit_20278925/settings.json'))
  await page.keyboard.press('Escape')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const popup = () => page.locator('#popup')
  const choice = (name) => popup().getByRole('menuitem', { name: new RegExp('^' + name + '\\b') })
  const rightClickEditor = () =>
    page
      .locator('#editor .view-line')
      .first()
      .click({
        button: 'right',
        position: { x: 25, y: 11 },
      })
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
  const setClipboard = (text) => page.evaluate((text) => navigator.clipboard.writeText(text), text)
  const fileTab = (path) => page.locator('#tabs [title="' + path + '"]')
  const tabState = async (path, state) => {
    const badge = fileTab(path).locator('.tab-state')
    await fileTab(path).getByText(state, { exact: true }).waitFor()
    assert.equal(await badge.textContent(), state)
    assert.ok(await badge.getAttribute('title'))
  }
  const activeFile = (path) => page.locator('#tabs .active[title="' + path + '"]').waitFor()
  const openFile = async (path) => {
    await page.locator('#tree .treeRow[title="' + path + '"]').click()
    await activeFile(path)
  }
  await fileTab('README.md').click()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Shift+End')
  await rightClickEditor()
  await capture('editor-menu')
  assert.ok(await choice('Undo').isDisabled())
  assert.ok(await choice('Redo').isDisabled())
  await choice('Copy').click()
  assert.equal(await clipboard(), 'const greeting = "hello"')
  await rightClickEditor()
  await choice('Cut').click()
  await tabState('README.md', '●')
  assert.equal(await clipboard(), 'const greeting = "hello"')
  await rightClickEditor()
  await choice('Undo').click()
  await tabState('README.md', 'K')
  await page.click('[data-menu="Edit"]')
  await choice('Redo').click()
  await tabState('README.md', '●')
  await setClipboard('buffer pasted')
  await rightClickEditor()
  await choice('Paste').click()
  await page.locator('#editor .view-lines').getByText('buffer pasted').waitFor()
  await rightClickEditor()
  await choice('Select All').click()
  await rightClickEditor()
  await choice('Copy').click()
  assert.equal(await clipboard(), 'buffer pasted\n')
  // Reverse selections must reach the input element with ordered bounds.
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
  await page.keyboard.type('replacement')
  await page.locator('#editor .view-lines').getByText('replacement', { exact: true }).waitFor()
  await page.keyboard.press('Control+z')
  await page.locator('#editor .view-lines').getByText('buffer pasted').waitFor()
  await rightClickEditor()
  await choice('Find').click()
  await page.locator('#editor .find-widget.visible').waitFor()
  await page.keyboard.press('Escape')
  await rightClickEditor()
  await choice('Replace').click()
  await page.locator('#editor .find-widget .replace-part:visible').waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+w')
  await page.click('#prompt-confirm')
  await openFile('index.ts')
  for (const [query, expected] of [
    ['copy file path', '/work/fairedit/index.ts'],
    ['copy relative', 'index.ts'],
    ['git branch', 'main'],
    ['git copy commit', 'e'.repeat(40)],
  ]) {
    await palette(query)
    await page.keyboard.press('Enter')
    assert.equal(await clipboard(), expected)
  }
  await palette('line comment')
  assert.equal(await activeCommand(), 'Toggle Line Comment')
  await page.keyboard.press('Enter')
  await tabState('index.ts', '●')
  await palette('compare disk')
  await page.keyboard.press('Enter')
  await page.waitForSelector('#review .monaco-diff-editor')
  await capture('compare-disk')
  await page.keyboard.press('Control+w')
  await activeFile('index.ts')
  await tabState('index.ts', '●')
  await page.keyboard.press('Control+z')
  await tabState('index.ts', 'K')
  const secondRow = page.locator('#editor .view-line').nth(1)
  await secondRow.waitFor({ state: 'hidden' })
  await openFile('Read me.md')
  await secondRow.waitFor()
  await fileTab('index.ts').click()
  await secondRow.waitFor({ state: 'hidden' })
  await page.keyboard.press('Alt+z')
  await secondRow.waitFor()
  await fileTab('Read me.md').click()
  await page.keyboard.press('Alt+z')
  await secondRow.waitFor({ state: 'hidden' })
  await fileTab('index.ts').click()
  await secondRow.waitFor()
  await fileTab('Read me.md').click()
  await secondRow.waitFor({ state: 'hidden' })
  await page.keyboard.press('Alt+z')
  await secondRow.waitFor()
  for (const wrap of ['off', '']) {
    await page.keyboard.press('Control+,')
    await setting('editor.wordWrap').selectOption(wrap)
    await page.click('#settings-save')
    await settingsClosed()
    await secondRow.waitFor({ state: wrap ? 'hidden' : 'visible' })
  }
  console.log('Markdown wrapping, tab-local toggles and explicit settings passed')
  await palette('trim trailing whitespace')
  assert.ok(await page.isVisible('#command-empty'))
  await page.keyboard.press('Escape')
  await tabState('Read me.md', 'R')
  assert.equal(await fileTab('Read me.md').locator(':scope > svg').count(), 1)
  await rightClickEditor()
  assert.ok(await choice('Cut').isDisabled())
  assert.ok(await choice('Paste').isDisabled())
  assert.ok(await choice('Replace').isDisabled())
  assert.ok(await choice('Copy').isEnabled())
  await page.keyboard.press('Escape')
  await fileTab('index.ts').click({ button: 'right' })
  await activeFile('Read me.md')
  await capture('tab-menu')
  await choice('Close to the Right').click()
  await activeFile('index.ts')
  await fileTab('index.ts').click({ button: 'right' })
  assert.ok(await choice('Close Others').isDisabled())
  await choice('Close All').click()
  await page.waitForSelector('#welcome')
  await page.locator('#recent-start .recent-open').filter({ hasText: 'README.md' }).click()
  await activeFile('README.md')
  console.log('Editor clipboard, undo, redo, find, replace, read-only commands and tab actions passed')
  const count = async (expected) => {
    assert.equal(await page.locator('.terminal-tab').count(), expected)
    assert.equal(await page.isVisible('#terminal-count'), !!expected)
    assert.equal(await page.textContent('#terminal-count'), expected ? String(expected) : '')
  }
  const activeTerminal = () => page.locator('.terminal-page:visible')
  const inputs = () =>
    page.evaluate(() => window.calls.filter((c) => c.args.op === 'termInput').map((c) => c.args.args))
  await count(0)
  await page.keyboard.press('Control+j')
  await page.locator('#pty').getByText('shell-1 ready').waitFor()
  await palette('new term')
  assert.equal(await activeCommand(), 'New Terminal Tab')
  await page.keyboard.press('Escape')
  await page.keyboard.press('a')
  await count(0)
  await page.click('#rail-term')
  await activeTerminal().getByText('shell-2 ready').waitFor()
  await palette('git history')
  assert.equal(await activeCommand(), 'Show Commit History')
  await page.keyboard.press('Escape')
  await page.keyboard.press('b')
  await page.keyboard.press('Control+Shift+t')
  await activeTerminal().getByText('shell-3 ready').waitFor()
  await page.keyboard.press('c')
  await count(2)
  assert.deepEqual(await inputs(), [
    { text: 'a', terminal: 1 },
    { text: 'b', terminal: 2 },
    { text: 'c', terminal: 3 },
  ])
  const waitForInput = (text) =>
    page.waitForFunction(
      (text) => window.calls.findLast((c) => c.args.op === 'termInput')?.args.args.text === text,
      text,
    )
  await setClipboard('from clipboard')
  await activeTerminal().locator('.xterm-screen').click({ button: 'right' })
  await capture('terminal-menu')
  assert.equal(await popup().getByRole('menuitem').count(), 2)
  assert.ok(await choice('Copy').isDisabled())
  assert.ok(await choice('Paste').isEnabled())
  assert.equal((await inputs()).length, 3)
  await page.keyboard.press('Escape')
  assert.equal((await inputs()).length, 3)
  await page.evaluate(() => window.pty(3, '\x1b[?2004hbracketed\r\n'))
  await activeTerminal().getByText('bracketed').waitFor()
  await activeTerminal().locator('.xterm-screen').click({ button: 'right' })
  await choice('Paste').click()
  await waitForInput('\x1b[200~from clipboard\x1b[201~')
  assert.deepEqual((await inputs()).at(-1), { text: '\x1b[200~from clipboard\x1b[201~', terminal: 3 })
  await page.locator('#pty .xterm-screen').click({ button: 'right' })
  await choice('Paste').click()
  await waitForInput('from clipboard')
  assert.deepEqual((await inputs()).at(-1), { text: 'from clipboard', terminal: 1 })
  const screen = await activeTerminal().locator('.xterm-screen').boundingBox()
  await page.mouse.move(screen.x + 1, screen.y + 8)
  await page.mouse.down()
  await page.mouse.move(screen.x + 110, screen.y + 8, { steps: 7 })
  await page.mouse.up()
  await page.mouse.click(screen.x + 36, screen.y + 8, { button: 'right' })
  await choice('Copy').click()
  assert.ok((await clipboard()).startsWith('shell-3'))
  await page.evaluate(() => window.pty(3, '\x1b[?1000htracking\r\n'))
  await activeTerminal().getByText('tracking', { exact: true }).waitFor()
  await setClipboard('while tracking')
  const beforeTracking = (await inputs()).length
  await activeTerminal().locator('.xterm-screen').click({ button: 'right' })
  await choice('Paste').click()
  await waitForInput('\x1b[200~while tracking\x1b[201~')
  assert.equal((await inputs()).length, beforeTracking + 1)
  await page.evaluate(() => window.pty(3, '\x1b[?1000l'))
  console.log('Explicit terminal copy and paste, independent destinations and mouse tracking passed')
  await page.locator('.terminal-tab.active').dblclick()
  await page.fill('#filename', 'Review')
  await page.click('#prompt-confirm')
  await page.locator('.terminal-tab.active').getByText('Review').waitFor()
  await page.keyboard.press('Control+Tab')
  await page.locator('#editor').waitFor()
  await page.evaluate(() => window.pty(3, 'still-running\r\n'))
  await page.click('#rail-term')
  await activeTerminal().getByText('still-running').waitFor()
  assert.ok(await page.isVisible('#terminal-panel'))
  await page.keyboard.press('Control+j')
  await page.waitForSelector('#terminal-panel', { state: 'hidden' })
  await count(2)
  await page.click('#rail-term', { button: 'right' })
  await page.locator('#popup').getByText('Terminal 1').click()
  await activeTerminal().getByText('shell-2 ready').waitFor()
  await page.evaluate(() => window.emit('termExit', { id: 3 }))
  await count(1)
  await page.locator('.terminal-tab.active button').click()
  await page.click('#prompt-cancel')
  await count(1)
  await page.locator('.terminal-tab.active button').click()
  await page.click('#prompt-confirm')
  await count(0)
  await page.keyboard.press('Control+j')
  await page.locator('#pty').getByText('shell-1 ready').waitFor()
  await page.click('#end-term')
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.args.op === 'termClose').map((c) => c.args.args.terminal),
    ),
    [2, 1],
  )
  await page.click('#rail-term')
  for (let i = 1; i < 5; i++) await page.click('#new-terminal')
  await page.click('#new-terminal')
  await page.locator('#message').getByText('Close a terminal tab', { exact: false }).waitFor()
  await count(5)
  await page.keyboard.press('Control+j')
  await page.locator('#pty').getByText('shell-9 ready').waitFor()
  await count(5)
  await page.setViewportSize({ width: 760, height: 480 })
  await page.locator('.terminal-page:visible .xterm').waitFor()
  assert.ok((await activeTerminal().boundingBox()).height >= 70)
  assert.equal(await page.locator('#tabs .active').count(), 1)
  await page.evaluate(() => window.emit('termExit', { id: 8 }))
  await count(4)
  await page.keyboard.press('d')
  assert.deepEqual((await inputs()).at(-1), { text: 'd', terminal: 9 })
  await page.setViewportSize({ width: 1150, height: 720 })
  await openFile('index.ts')
  await page.keyboard.type('pending edit')
  await tabState('index.ts', '●')
  const keepTerminal = page.locator('.terminal-tab').first()
  await keepTerminal.click({ button: 'right' })
  await choice('Close Others').click()
  await page.waitForSelector('#dialog[open]')
  assert.match(await page.textContent('#prompt-body'), /index\.ts.*3 terminals/)
  await page.click('#prompt-cancel')
  await count(4)
  await activeFile('index.ts')
  await tabState('index.ts', '●')
  await keepTerminal.click({ button: 'right' })
  await choice('Close Others').click()
  await page.waitForSelector('#dialog[open]')
  await page.evaluate(() => window.emit('termExit', { id: 4 }))
  await page.click('#prompt-confirm')
  await count(3)
  await activeFile('index.ts')
  await fileTab('README.md').click({ button: 'right' })
  await choice('Close Others').click()
  await page.click('#prompt-confirm')
  await activeFile('README.md')
  await count(0)
  assert.equal(await page.locator('#tabs [role=tab]').count(), 1)
  await page.locator('#pty .xterm-screen').click()
  await page.keyboard.press('e')
  assert.deepEqual((await inputs()).at(-1), { text: 'e', terminal: 9 })
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.args.op === 'termClose').map((c) => c.args.args.terminal),
    ),
    [2, 1, 5, 6, 7],
  )
  console.log(
    'Close Others preserved the target, handled cancellation and shell exit, and kept the debug panel',
  )
  console.log('Independent tab and panel input, hidden output, rename, confirmation and PTY limit passed')
  await open(false)
  await page.locator('#recent-start .recent-open').filter({ hasText: '/work/fairedit' }).first().click()
  await page.waitForSelector('#tree .treeRow')
  const files = [
    'a.ts',
    'b.ts',
    'c.ts',
    'd.ts',
    'e.ts',
    'a-very-long-new-example-name.h',
    'f.ts',
    'late.ts',
    'error.ts',
    'new.ts',
  ]
  await page.evaluate((names) => window.addFiles(names), files)
  await page.keyboard.press('F5')
  const titles = () => page.locator('.file-tab').evaluateAll((nodes) => nodes.map((n) => n.title))
  const slots = () =>
    page.locator('.file-tab').evaluateAll((nodes) =>
      nodes.map((n) => {
        const { x, width } = n.getBoundingClientRect()
        return [x, width]
      }),
    )
  for (const name of files.slice(0, 3)) await openFile(name)
  const before = await slots()
  assert.deepEqual(await titles(), files.slice(0, 3))
  assert.equal(await page.locator('.file-tab[data-state=R]').count(), 3)
  await fileTab('a.ts').click()
  await openFile(files[5])
  assert.deepEqual(await titles(), ['a.ts', files[5], 'c.ts'])
  assert.deepEqual(await slots(), before)
  await page.keyboard.press('Control+Tab')
  await activeFile('c.ts')
  await fileTab('c.ts').dblclick()
  await tabState('c.ts', 'K')
  await fileTab('a.ts').click()
  await page.keyboard.type('edit')
  await tabState('a.ts', '●')
  await fileTab('a.ts').click({ button: 'right' })
  assert.ok(await choice('Keep Open').isDisabled())
  await page.keyboard.press('Escape')
  await page.evaluate(() => (window.refuseSave = true))
  await page.keyboard.press('Control+s')
  await page.locator('#message').getByText('Cannot save test file', { exact: false }).waitFor()
  await tabState('a.ts', '●')
  await page.click('#dismiss')
  await page.evaluate(() => {
    window.refuseSave = false
    window.delaySave = true
  })
  await fileTab('a.ts').click()
  await page.keyboard.press('Control+s')
  await page.waitForFunction(() => !!window.commitSave)
  await tabState('a.ts', '●')
  await page.keyboard.type('another change')
  await page.evaluate(() => {
    window.delaySave = false
    window.commitSave()
  })
  await page.locator('#save:enabled').waitFor()
  await tabState('a.ts', '●')
  await page.keyboard.press('Control+s')
  await tabState('a.ts', 'W')
  await fileTab('a.ts').dblclick()
  await tabState('a.ts', 'W')
  await fileTab('a.ts').click()
  await page.keyboard.type('more')
  await tabState('a.ts', '●')
  await page.keyboard.press('Control+z')
  await tabState('a.ts', 'W')
  assert.deepEqual(await slots(), before)
  await openFile('d.ts')
  await page.keyboard.type('pending')
  await tabState('d.ts', '●')
  assert.deepEqual(await page.locator('.file-tab .tab-state').allTextContents(), ['W', 'R', 'K', '●'])
  assert.equal(await page.locator('.file-tab button.dirty').count(), 0)
  await capture('kept-tabs')
  await openFile('e.ts')
  await openFile('f.ts')
  const full = await titles()
  await page.locator('#tree .treeRow').filter({ hasText: 'error.ts' }).click()
  await page.locator('#message').getByText('Cannot open test file', { exact: false }).waitFor()
  assert.deepEqual(await titles(), full)
  await page.click('#dismiss')
  await page.locator('#tree .treeRow').filter({ hasText: 'late.ts' }).click()
  await page.waitForFunction(() => !!window.releaseOpen)
  await fileTab(files[5]).click({ button: 'right' })
  await choice('Keep Open').click()
  await page.evaluate(() => window.releaseOpen())
  await activeFile('late.ts')
  assert.deepEqual(await titles(), [...full, 'late.ts'])
  await openFile('new.ts')
  assert.deepEqual(await titles(), ['a.ts', files[5], 'c.ts', 'd.ts', 'new.ts', 'f.ts', 'late.ts'])
  await tabState('a.ts', 'W')
  await tabState('c.ts', 'K')
  await tabState('d.ts', '●')
  await fileTab('c.ts').click({ button: 'right' })
  await choice('Keep Open').click()
  await tabState('c.ts', 'R')
  assert.equal(await fileTab('f.ts').count(), 0)
  assert.equal(await page.locator('.file-tab[data-state=R]').count(), 3)
  await page.locator('#tree .treeRow').filter({ hasText: 'new.ts' }).dblclick()
  await tabState('new.ts', 'K')
  console.log(
    'Three stable LRU slots, Keep Open, dirty and saved states, failed and delayed operations passed',
  )
  await open(true)
  await page.waitForSelector('#ssh-start[data-state="connected"]')
  assert.equal(await page.isVisible('#remote-picker'), false)
  assert.equal(await page.isVisible('#welcome .wordmark'), false)
  assert.equal(await page.textContent('#tabs .tab'), 'SSH · rpi')
  assert.equal(await page.textContent('#ssh-state'), 'Connected to')
  assert.equal(await page.textContent('#ssh-name'), 'rpi')
  assert.equal(await page.textContent('#workspace-path'), '/home/pi')
  assert.deepEqual(await page.locator('#recent-start .recent-name').allTextContents(), [
    'projects',
    'index.ts',
    'notes.txt',
  ])
  assert.equal(await page.evaluate(() => window.calls.some((c) => c.cmd === 'remote_picker')), false)
  await capture('ssh-home')
  await page.evaluate(() => window.dropHost())
  await page.waitForSelector('#ssh-start[data-state="offline"]')
  await page.click('#retry-ssh')
  await page.waitForSelector('#ssh-start[data-state="connected"]')
  await page.click('#remote-open')
  await page.waitForSelector('#picker-list .pick-row')
  assert.equal(await page.inputValue('#picker-path'), '/home/pi/')
  assert.equal(
    await page.evaluate(
      () => window.calls.filter((c) => c.cmd === 'request' || c.cmd === 'open_workspace').length,
    ),
    0,
  )
  assert.deepEqual(await page.locator('#picker-places button > span:last-child').allTextContents(), [
    'Home',
    'File system',
    'projects',
    'index.ts',
    'notes.txt',
  ])
  assert.equal(await page.textContent('#endpoint-name'), 'SSH: rpi')
  const shortcut = page.locator('.pick-row').filter({ hasText: 'latest' })
  assert.equal(await shortcut.getAttribute('aria-disabled'), 'true')
  assert.equal(await shortcut.locator('.entry-kind').textContent(), 'Symlink')
  assert.equal(await shortcut.isDisabled(), true)
  await shortcut.dispatchEvent('dblclick')
  assert.equal(await page.inputValue('#picker-path'), '/home/pi/')
  assert.ok(await page.isVisible('#remote-picker'))
  await capture('picker')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#remote-picker', { state: 'hidden' })
  assert.equal(await page.textContent('#ssh-state'), 'Connected to')
  await page.click('#remote-open')
  await page.waitForSelector('#picker-list .pick-row')
  assert.equal(
    await page.evaluate(
      () => window.calls.filter((c) => c.cmd === 'remote_picker' && c.args.action === 'start').length,
    ),
    0,
  )
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length), 0)
  await page.click('#picker-next')
  await page.getByText('last.txt', { exact: true }).waitFor()
  await page.click('#picker-prev')
  await page.check('#picker-hidden')
  await page.getByText('.hidden', { exact: true }).waitFor()
  await page.fill('#picker-path', '/denied')
  await page.press('#picker-path', 'Enter')
  await page.waitForSelector('#picker-empty.error')
  await page.fill('#picker-path', '~/pr')
  await page.locator('#picker-list .pick-row').first().waitFor()
  await page.press('#picker-path', 'Tab')
  await page.waitForFunction(() => document.querySelector('#picker-path').value === '/home/pi/projects/')
  await page.click('#picker-accept')
  await page.waitForSelector('#tree .treeRow')
  const launch = await page.evaluate(() => window.calls.find((c) => c.cmd === 'open_workspace').args)
  assert.equal(launch.choice.path, '/home/pi/projects')
  assert.ok(launch.choice.picker)
  assert.equal(
    launch.choice.picker,
    await page.evaluate(() => window.calls.findLast((c) => c.cmd === 'connect_host').args.picker),
  )
  assert.equal(await page.isVisible('#version-note'), false)
  assert.equal(launch.choice.file, false)
  await page.keyboard.press('Control+o')
  await page.waitForSelector('#picker-list .pick-row')
  await page.locator('#picker-list .pick-row').filter({ hasText: 'index.ts' }).dblclick()
  await page.waitForSelector('#tabs [role=tab]')
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length), 1)
  await page.keyboard.press('Control+Shift+o')
  await page.waitForSelector('#picker-list .pick-row')
  await page.click('#picker-up')
  await page.waitForFunction(() => document.querySelector('#picker-path').value === '/home/pi/')
  await page.locator('#picker-list .pick-row').filter({ hasText: 'projects' }).dblclick()
  await page.waitForFunction(() => document.querySelector('#picker-path').value === '/home/pi/projects/')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#remote-picker', { state: 'hidden' })
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length), 1)
  await page.keyboard.press('Control+o')
  await page.locator('#picker-places').getByText('index.ts').click()
  await page.locator('#tabs [title="src/index.ts"]').waitFor()
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length), 1)
  await page.keyboard.press('Control+w')
  await page.locator('#tabs [title="src/index.ts"]').waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+,')
  await setting('editor.tabSize').waitFor()
  assert.equal(await page.textContent('#settings-path'), '~/.fairedit/settings.json')
  await setting('editor.fontSize').selectOption('16')
  await page.click('#settings-save')
  await settingsClosed()
  assert.equal(await page.evaluate(() => window.preferences.remote.values['editor.fontSize']), 16)
  await page.keyboard.press('Control+,')
  await scope('user').click()
  assert.equal(await setting('editor.tabSize').isDisabled(), true)
  assert.equal(await page.isDisabled('#settings-reset'), true)
  await scope('workspace').click()
  assert.equal(await setting('editor.tabSize').locator('option:checked').textContent(), 'Remote · 2')
  assert.equal(await setting('editor.fontSize').locator('option:checked').textContent(), 'Remote · 16 px')
  await setting('editor.tabSize').selectOption('8')
  await setting('editor.wordWrap').selectOption('on')
  await setting('search.maxFileSize').selectOption('4194304')
  await capture('settings')
  await page.click('#settings-save')
  await settingsClosed()
  assert.ok((await page.textContent('#spaces')).endsWith('8'))
  assert.deepEqual(await page.evaluate(() => window.preferences.workspace.values), {
    'editor.tabSize': 8,
    'editor.wordWrap': 'on',
    'search.maxFileSize': 4194304,
  })
  await page.keyboard.press('Control+Shift+f')
  const searches = () =>
    page.evaluate(() =>
      window.calls.filter((c) => ['search', 'cancelSearch'].includes(c.args.op)).map((c) => c.args),
    )
  const typeQuery = (word) =>
    page.evaluate((word) => {
      const query = document.getElementById('query')
      query.value = ''
      for (const ch of word) {
        query.value += ch
        query.dispatchEvent(new InputEvent('input', { data: ch }))
      }
    }, word)
  await typeQuery('greeting')
  assert.deepEqual(await searches(), [])
  await page.waitForFunction(() =>
    window.calls.some((c) => c.args.op === 'search' && c.args.args.maxFileSize === 4194304),
  )
  const [first] = await searches()
  assert.equal(first.args.query, 'greeting')
  await typeQuery('greeter')
  assert.deepEqual(
    (await searches()).map((r) => [r.op, r.args.token]),
    [
      ['search', first.args.token],
      ['cancelSearch', first.args.token],
    ],
  )
  const query = page.locator('#query')
  await query.dispatchEvent('compositionstart')
  await typeQuery('candidate')
  await query.press('Enter')
  await page.evaluate(async (token) => {
    window.emit('search', { token, done: true, items: [{ path: 'old.txt' }], scanned: 1 })
    await new Promise((resolve) => setTimeout(resolve, 260))
  }, first.args.token)
  assert.equal((await searches()).length, 2)
  assert.equal(await page.locator('#results .hit').count(), 0)
  await typeQuery('\u6587\u4ef6')
  await query.dispatchEvent('compositionend')
  await page.waitForFunction(() => window.calls.filter((c) => c.args.op === 'search').length === 2)
  const second = (await searches()).at(-1)
  assert.equal(second.args.query, '\u6587\u4ef6')
  await query.fill('')
  assert.deepEqual((await searches()).at(-1).args, { token: second.args.token })
  await typeQuery('instant')
  await query.press('Enter')
  await query.press('Enter')
  await query.press('Escape')
  const recentSearch = (await searches()).slice(4)
  assert.deepEqual(
    recentSearch.map((r) => r.op),
    ['search', 'cancelSearch'],
  )
  assert.equal(recentSearch[0].args.query, 'instant')
  assert.equal(recentSearch[1].args.token, recentSearch[0].args.token)
  await query.fill('')
  console.log('Debounced typing and IME composition, cancelled stale searches and flushed on Enter')
  await page.keyboard.press('Control+Shift+e')
  await page.click('#open-settings')
  await page.click('#settings-reset')
  await page.click('#settings-save')
  await settingsClosed()
  assert.ok((await page.textContent('#spaces')).endsWith('2'))
  assert.deepEqual(await page.evaluate(() => window.preferences.workspace.values), {})
  assert.equal(
    await page.evaluate(() =>
      window.calls.some((c) => c.cmd === 'settings' && c.args.change && c.args.scope === 'user'),
    ),
    false,
  )
  await page.click('#new-folder')
  await page.fill('#filename', 'test-folder')
  await page.click('#prompt-confirm')
  const tree = (s) => page.locator('#tree .treeRow').filter({ hasText: s })
  await tree('test-folder').waitFor()
  assert.equal(await tree('latest').locator('.entry-kind').textContent(), 'Symlink')
  assert.equal(await tree('latest').isDisabled(), true)
  assert.equal(await tree('pipe').locator('.entry-kind').textContent(), 'Special')
  assert.equal(await tree('index.ts').locator('.entry-kind').count(), 0)
  await capture('links')
  await page.keyboard.press('Control+Shift+g')
  const gitLink = page.locator('#changes .hit').filter({ hasText: 'latest' })
  await gitLink.waitFor()
  assert.equal(await gitLink.locator('.entry-kind').textContent(), 'Symlink')
  assert.equal(await gitLink.locator('.gitFlag').textContent(), ' T')
  assert.equal(await gitLink.isEnabled(), true)
  await gitLink.click()
  await page.locator('#review .diff-card[data-path="latest"] .patch-code').waitFor()
  assert.equal(
    await page
      .locator('#review .diff-card[data-path="latest"] button[title="Open the working file"]')
      .count(),
    0,
  )
  assert.equal(
    await page.evaluate(() =>
      window.calls.some((c) => c.args.op === 'open' && c.args.args.path === 'latest'),
    ),
    false,
  )
  await page.keyboard.press('Control+w')
  assert.equal(await page.locator('#changes .hit').filter({ hasText: 'Read me.md' }).isEnabled(), true)
  await capture('git-links')
  await palette()
  await capture('command-palette')
  await page.fill('#command-query', 'SSH')
  await capture('ssh-commands')
  await page.fill('#command-query', 'update remote')
  assert.equal(await activeCommand(), 'Update Remote Service Now')
  await page.fill('#command-query', 'ssh update')
  assert.equal(await activeCommand(), 'Update Remote Service Now')
  await page.fill('#command-query', 'ursn')
  assert.equal(await activeCommand(), 'Update Remote Service Now')
  assert.equal(
    await page.evaluate(() => window.calls.some((c) => c.args.op === 'updateRemoteService')),
    false,
  )
  await page.keyboard.press('Enter')
  await page.locator('#message').getByText('Remote service updated', { exact: false }).waitFor()
  assert.equal(
    await page.evaluate(() => window.calls.filter((c) => c.args.op === 'updateRemoteService').length),
    1,
  )
  await page.click('#dismiss')
  console.log('An explicit SSH command updates only the selected host')
  const historyCalls = () =>
    page.evaluate(() => window.calls.filter((c) => c.args.op === 'gitHistory').length)
  assert.equal(await historyCalls(), 0)
  await palette('git history')
  await page.locator('#command-list [aria-selected=true]').click()
  await page.waitForSelector('.commit-row.push-boundary')
  assert.equal(await historyCalls(), 1)
  assert.equal(await page.textContent('#history-upstream'), 'origin/main')
  assert.equal(await page.locator('.push-boundary').count(), 1)
  assert.equal(await page.textContent('.push-boundary .commit-subject'), 'Document keyboard shortcuts')
  await capture('git-history')
  assert.ok(await page.isVisible('#uncommitted'))
  await page.click('#uncommitted')
  await page.locator('#review .patch-code').first().waitFor()
  assert.equal(await page.locator('.diff-card').count(), 4)
  await capture('git-working')
  await page.getByRole('button', { name: /^Staged/ }).click()
  await page.locator('#review .patch-code').first().waitFor()
  assert.equal(await page.locator('.diff-card').count(), 2)
  await page.getByRole('button', { name: /^Unstaged/ }).click()
  await page.locator('#review .patch-code').first().waitFor()
  assert.equal(await page.locator('.diff-card').count(), 3)
  await page.locator('.commit-row').first().click()
  await page.locator('.diff-card[data-path="src/search.ts"] .patch-code').waitFor()
  assert.equal(await page.locator('.diff-tab').count(), 1)
  assert.equal(await page.locator('.diff-card').count(), 3)
  assert.match(await page.textContent('#commit-meta'), /Not pushed to origin\/main/)
  assert.equal(await page.locator('#commit-message b').count(), 0)
  await capture('git-commit')
  await page.getByRole('button', { name: 'Split', exact: true }).click()
  await page.waitForSelector('.patch-code.split')
  await capture('git-split')
  const fixture = page.locator('.diff-card[data-path="tests/fixtures.txt"]')
  await fixture.getByText('Load diff').click()
  await fixture.getByText('First page').waitFor()
  await fixture.getByText('Next').click()
  await fixture.getByText('Last page').waitFor()
  await page.keyboard.press('Control+w')
  await activeFile('index.ts')
  console.log(
    'Working, staged, unstaged and commit reviews, split view, paged patches and disk comparison passed',
  )
  await page.click('#refresh-git')
  await page.click('#toggle-history')
  await page.click('#toggle-history')
  assert.equal(await historyCalls(), 1)
  await page.locator('#history-list').evaluate((el) => (el.scrollTop = el.scrollHeight))
  await page.waitForFunction(() => document.querySelector('#history-list').scrollHeight >= 4800)
  assert.equal(await historyCalls(), 2)
  assert.ok((await page.locator('.commit-row').count()) < 50)
  await page.click('#toggle-history')
  await page.keyboard.press('Control+Shift+e')
  await tree('index.ts').click({ button: 'right' })
  await capture('files')
  await page.locator('#popup').getByText('Download File As…').click()
  await page.waitForSelector('#transfer-progress')
  assert.equal(await page.textContent('#transfer-amount'), '256.0 KiB of 1.0 MiB')
  await capture('progress')
  await page.click('#cancel-transfer')
  await page.waitForSelector('#transfer-progress', { state: 'hidden' })
  await tree('test-folder').click({ button: 'right' })
  await page.locator('#popup').getByText('Upload File Here…').click()
  await page.waitForSelector('#toast')
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.cmd === 'transfer').map((c) => [c.args.direction, c.args.path]),
    ),
    [
      ['download', 'index.ts'],
      ['upload', 'test-folder'],
    ],
  )
  await page.click('#dismiss')
  await tree('index.ts').click({ button: 'right' })
  await page.locator('#popup').getByText('Rename…').click()
  await page.fill('#filename', 'app.ts')
  await page.click('#prompt-confirm')
  await tree('app.ts').waitFor()
  assert.ok(await page.locator('#tabs [role=tab]').getByText('app.ts').count())
  await tree('app.ts').click({ button: 'right' })
  await page.locator('#popup').getByText('Move…').click()
  await page.fill('#filename', 'test-folder/app.ts')
  await page.click('#prompt-confirm')
  await page.locator('#tabs [title="test-folder/app.ts"]').waitFor()
  await tree('test-folder').click()
  const moved = page.locator('#tree .treeRow[title="test-folder/app.ts"]')
  await moved.waitFor()
  await moved.click()
  await page.keyboard.press('Control+Shift+e')
  await page.evaluate(() => window.insertSibling())
  await page.keyboard.press('F5')
  await tree('another').waitFor()
  assert.equal(await page.getAttribute('#tree .treeRow.focused', 'title'), 'test-folder/app.ts')
  await page.keyboard.press('F2')
  assert.equal(await page.inputValue('#filename'), 'app.ts')
  await page.click('#prompt-cancel')
  await page.waitForSelector('#dialog', { state: 'hidden' })
  await page.keyboard.press('Delete')
  await page.locator('#prompt-body').getByText('test-folder/app.ts', { exact: false }).waitFor()
  await page.click('#prompt-cancel')
  await moved.waitFor()
  await moved.click({ button: 'right' })
  await page.locator('#popup').getByText('Delete…').click()
  await page.click('#prompt-confirm')
  await moved.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('#tabs [title="test-folder/app.ts"]').count(), 0)
  await page.keyboard.press('Control+o')
  await page.locator('#picker-places').getByText('notes.txt').click()
  await page.locator('#tabs [title="notes.txt"]').waitFor()
  const single = await page.evaluate(
    () => window.calls.findLast((c) => c.cmd === 'open_workspace').args.choice,
  )
  assert.equal(single.file, true)
  assert.equal(single.path, '/home/pi/notes.txt')
  assert.equal(await page.locator('#tree .treeRow').count(), 1)
  const sessions = await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length)
  await page.keyboard.press('Control+o')
  await page.locator('#picker-places').getByText('notes.txt').click()
  await page.waitForSelector('#remote-picker', { state: 'hidden' })
  assert.equal(
    await page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').length),
    sessions,
  )
  await open(true)
  await page.waitForSelector('#ssh-start[data-state="connected"]')
  await page.locator('#recent-start .recent-open').filter({ hasText: 'projects' }).first().click()
  await page.waitForSelector('#tree .treeRow')
  assert.equal(
    await page.evaluate(() => window.calls.find((c) => c.cmd === 'open_workspace').args.choice.picker),
    1,
  )
  await page.click('#rail-term')
  await activeTerminal().getByText('shell-1 ready').waitFor()
  await page.click('#rail-term', { modifiers: ['Shift'] })
  await activeTerminal().getByText('shell-2 ready').waitFor()
  await page.keyboard.press('Control+j')
  await page.locator('#pty').getByText('shell-3 ready').waitFor()
  const retentionChoice = (name) => popup().getByText('Keep for ' + name, { exact: true })
  const checkRetention = async (name) => {
    await page.click('#endpoint')
    assert.deepEqual(
      await popup()
        .getByText(/^Keep for /)
        .allTextContents(),
      ['Keep for 30 minutes', 'Keep for 8 hours', 'Keep for 7 days'],
    )
    assert.equal(await retentionChoice(name).locator('svg').count(), 1)
    assert.equal(await popup().locator('button svg').count(), 1)
  }
  await checkRetention('8 hours')
  await page.evaluate(() => (window.refuseRetention = true))
  await retentionChoice('7 days').click()
  await page.locator('#message').getByText('Retention unavailable', { exact: false }).waitFor()
  await page.evaluate(() => (window.refuseRetention = false))
  await checkRetention('8 hours')
  for (const [name, seconds] of [
    ['30 minutes', 1800],
    ['8 hours', 28800],
    ['7 days', 604800],
  ]) {
    await retentionChoice(name).click()
    await page
      .locator('#message')
      .getByText('kept for ' + name, { exact: false })
      .waitFor()
    assert.equal(
      await page.evaluate(
        () => window.calls.findLast((c) => c.args.op === 'setRetention').args.args.retention,
      ),
      seconds,
    )
    await checkRetention(name)
  }
  await capture('session-retention')
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.emit('disconnected', 'Interrupted'))
  await page.locator('#shell').getByText('Disconnected').waitFor()
  await checkRetention('7 days')
  assert.ok(await retentionChoice('8 hours').isDisabled())
  await popup().getByText('Stop Retrying').click()
  assert.match(await page.textContent('#link-message'), /7 days/)
  await page.locator('#pty .xterm-screen').click({ button: 'right' })
  assert.ok(await page.locator('#popup').getByText('Paste').isDisabled())
  await page.keyboard.press('Escape')
  await page.keyboard.press('x')
  await page.click('#rail-term')
  await page.keyboard.press('y')
  await count(2)
  assert.deepEqual(await inputs(), [])
  await page.click('#retry-ssh')
  await activeTerminal().getByText('resumed-2').waitFor()
  await page.locator('#pty').getByText('resumed-3').waitFor()
  await checkRetention('7 days')
  await page.keyboard.press('Escape')
  await page.locator('.terminal-tab').getByText('Terminal 1').click()
  await activeTerminal().getByText('resumed-1').waitFor()
  await page.keyboard.press('z')
  assert.deepEqual(await inputs(), [{ text: 'z', terminal: 1 }])
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls
        .filter((c) => c.args.op === 'termResume')
        .map((c) => c.args.args.terminal)
        .sort(),
    ),
    [1, 2, 3],
  )
  await page.evaluate(() => window.emit('disconnected', 'Interrupted again'))
  await page.click('#endpoint')
  await page.locator('#popup').getByText('Start New Session…').click()
  await page.click('#prompt-confirm')
  await page.waitForSelector('#terminal-panel', { state: 'hidden' })
  await count(0)
  assert.equal(await page.locator('.terminal-host .xterm').count(), 0)
  await checkRetention('8 hours')
  await page.keyboard.press('Escape')
  console.log('Verified SSH session durations, failed changes, resume and fresh defaults')
  console.log('Restored every terminal independently and discarded input while offline')

  // A foreground shell must not hide conflicting drafts on reconnect. Hold
  // replies so a second disconnect can race the previous connection's checks.
  await page.evaluate(() => window.addFiles(['a.txt', 'b.txt', 'c.txt', 'clean.txt', 'idle.txt']))
  await page.keyboard.press('F5')
  await openFile('idle.txt')
  for (const file of ['a.txt', 'b.txt', 'c.txt']) {
    await openFile(file)
    await page.keyboard.type('draft-' + file)
    await tabState(file, '●')
  }
  await page.click('#rail-term')
  await activeTerminal().getByText('shell-4 ready').waitFor()
  await page.evaluate(() => {
    window.checks = []
    window.statFile = (path) => new Promise((resolve) => window.checks.push({ path, resolve }))
    window.emit('disconnected', 'Checking drafts')
  })
  await page.click('#retry-ssh')
  await activeTerminal().getByText('resumed-4').waitFor()
  assert.deepEqual(await page.evaluate(() => window.checks.map((c) => c.path)), ['c.txt', 'b.txt'])
  await page.evaluate(() => {
    window.statFile = (path) => {
      if (path === 'b.txt') throw new Error('File unavailable')
      return { version: path === 'a.txt' ? '2' : '1', size: '25' }
    }
    window.emit('disconnected', 'Checking drafts again')
  })
  await page.click('#retry-ssh')
  const diskMark = (path) => fileTab(path).locator('.tab-disk')
  await diskMark('a.txt').waitFor()
  await diskMark('b.txt').waitFor()
  await page.evaluate(() => window.checks.forEach((c) => c.resolve({ version: '3', size: '25' })))
  const checkedFiles = () =>
    page.evaluate(() => {
      const last = window.calls.findLastIndex((c) => c.cmd === 'open_workspace')
      return window.calls
        .slice(last)
        .filter((c) => c.args.op === 'stat')
        .map((c) => c.args.args.path)
    })
  assert.deepEqual(await checkedFiles(), ['c.txt', 'b.txt', 'a.txt'])
  assert.equal(await diskMark('a.txt').textContent(), '!')
  assert.equal(await diskMark('b.txt').textContent(), '?')
  assert.equal(await diskMark('c.txt').count(), 0)
  assert.ok(await activeTerminal().isVisible())
  await capture('reconnected-drafts')
  await fileTab('a.txt').click()
  await page.locator('#editor .view-line').filter({ hasText: 'draft-a.txt' }).waitFor()
  await page.locator('#crumbs').getByText('Changed on disk · Compare').click()
  await page.waitForSelector('#review .monaco-diff-editor')
  await page.keyboard.press('Control+w')
  await activeFile('a.txt')
  await page.keyboard.press('Control+End')
  await page.keyboard.type('gree')
  await page.keyboard.press('Control+Space')
  await page.waitForSelector('#editor .suggest-widget.visible .monaco-list-row')
  await page.keyboard.press('Escape')
  await fileTab('b.txt').click()
  await page.locator('#crumbs').getByText('Could not check file · Retry').waitFor()
  await page.evaluate(() => (window.statFile = undefined))
  await page.locator('#crumbs .warning').click()
  await diskMark('b.txt').waitFor({ state: 'detached' })
  await openFile('clean.txt')
  await page.evaluate(() => window.emit('disconnected', 'New session with drafts'))
  await page.click('#endpoint')
  await popup().getByText('Start New Session…').click()
  await page.click('#prompt-confirm')
  await diskMark('a.txt').waitFor({ state: 'detached' })
  assert.deepEqual(await checkedFiles(), ['b.txt', 'a.txt', 'c.txt', 'clean.txt'])
  for (const file of ['a.txt', 'b.txt', 'c.txt']) await tabState(file, '●')
  await activeFile('clean.txt')
  // An interrupted save may have reached the server. Check that file as soon
  // as its stale acknowledgement retires, without replaying the write.
  await fileTab('a.txt').click()
  await page.evaluate(() => (window.delaySave = true))
  await page.keyboard.press('Control+s')
  await page.waitForFunction(() => !!window.commitSave)
  await page.evaluate(() => {
    window.statFile = (path) => ({ version: path === 'a.txt' ? '2' : '1', size: '25' })
    window.emit('disconnected', 'Save interrupted')
  })
  await page.click('#retry-ssh')
  await page.waitForFunction(() => document.querySelector('#endpoint').dataset.state === 'connected')
  assert.deepEqual(await checkedFiles(), ['b.txt', 'c.txt'])
  await page.evaluate(() => window.commitSave())
  await diskMark('a.txt').waitFor()
  await tabState('a.txt', '●')
  assert.deepEqual(await checkedFiles(), ['b.txt', 'c.txt', 'a.txt'])
  assert.equal(
    await page.evaluate(
      () => window.calls.filter((c) => c.args.op === 'save' && c.args.args.path === 'a.txt').length,
    ),
    1,
  )
  console.log('Rechecked drafts before the visible clean file, ignored late checks and kept unsaved edits')

  await open(false)
  await page.locator('#recent-start .recent-open').filter({ hasText: 'README.md' }).click()
  await activeFile('README.md')
  await page.keyboard.type('unsaved')
  await tabState('README.md', '●')
  await page.evaluate(() => (window.folderResult = 'existing'))
  await page.keyboard.press('Control+Shift+o')
  await page.waitForFunction(() => window.calls.some((c) => c.args.mode === 'folder'))
  assert.equal(await page.isVisible('#dialog'), false)
  await page.evaluate(() => (window.folderResult = 'new'))
  for (const accept of [false, true]) {
    await page.keyboard.press('Control+Shift+o')
    await page.getByText('Close workspace?', { exact: true }).waitFor()
    const pending = await page.evaluate(() => window.pending)
    assert.ok(pending)
    await page.click(accept ? '#prompt-confirm' : '#prompt-cancel')
    await page.waitForFunction(() => !window.pending && !document.body.inert)
    assert.deepEqual(
      await page.evaluate(() => window.calls.findLast((c) => c.cmd === 'finish_workspace').args),
      { pending, accept },
    )
    // Another window can claim the folder while confirmation is open.
    await activeFile('README.md')
    await tabState('README.md', '●')
  }
  assert.equal(await page.evaluate(() => window.calls.some((c) => c.args.action === 'destroy')), false)
  await page.keyboard.press('Control+s')
  await tabState('README.md', 'W')
  assert.match(
    await page.evaluate(() => window.calls.findLast((c) => c.args.op === 'save').args.args.text),
    /unsaved/,
  )
  console.log('Checked ownership before prompting and retained edits on cancellation and redirection')
  // A full-screen program can own the mouse and offer text through OSC 52. Only
  // the user's copy and paste actions may touch the clipboard.
  for (const [platform, force, copy, paste] of [
    ['Win32', 'Shift', ['Control', 'c'], 'Control+v'],
    ['Linux x86_64', 'Shift', ['Control', 'Shift', 'c'], 'Control+Shift+v'],
    ['MacIntel', 'Alt'],
  ]) {
    await open(false, platform)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.locator('#recent-start .recent-open').filter({ hasText: '/work/fairedit' }).first().click()
    await page.waitForSelector('#tree .treeRow')
    await page.keyboard.press('Control+j')
    await page.locator('#pty').getByText('shell-1 ready').waitFor()
    const show = (text) => page.evaluate((text) => window.pty(1, text), text)
    await show('\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[Hagent output\x1b[9;30H')
    await page.locator('#pty').getByText('agent output').waitFor()
    const { x, y } = await page.locator('#pty .xterm-screen').boundingBox()
    // Everything the program has received so far, apart from pointer motion.
    let log = ''
    const received = (text) =>
      page.waitForFunction(
        (log) =>
          window.calls
            .filter((c) => c.args.op === 'termInput')
            .map((c) => c.args.args.text)
            .join('')
            .replace(/\x1b\[<(35|39|43|51);\d+;\d+M/g, '') === log,
        (log += text),
      )
    const useMenu = async (name) => {
      await page.mouse.click(x + 200, y + 40, { button: 'right' })
      await choice(name).click()
    }
    const copyKeys = async () => {
      if (!copy) return useMenu('Copy')
      // A held key repeats. It must not copy first and then interrupt.
      for (const key of [...copy, 'c', 'c']) await page.keyboard.down(key)
      for (const key of copy.toReversed()) await page.keyboard.up(key)
    }
    await setClipboard(platform)
    await (paste ? page.keyboard.press(paste) : useMenu('Paste'))
    await received('\x1b[200~' + platform + '\x1b[201~')

    await page.keyboard.down(force)
    await page.mouse.click(x + 60, y + 40)
    await page.mouse.dblclick(x + 10, y + 8)
    await page.keyboard.up(force)
    await page.mouse.move(x + 90, y + 60, { steps: 3 })
    await copyKeys()
    assert.equal(await clipboard(), 'agent')
    await received('')
    await page.keyboard.press('Control+c')
    await received('\x03')

    const offer = async (text) => {
      await setClipboard('mine')
      await show('\x1b]52;c;' + btoa(text) + '\x07\x1b]52;c;?\x07')
      await received('')
      assert.equal(await clipboard(), 'mine')
    }
    await offer('offered')
    await copyKeys()
    assert.equal(await clipboard(), 'offered')
    // Windows shares this key with the interrupt, which output must not block.
    await received(platform === 'Win32' ? '\x03' : '')
    await offer('from the menu')
    await useMenu('Copy')
    assert.equal(await clipboard(), 'from the menu')
    await offer('stale')
    await page.keyboard.press('x')
    await received('x')
    await page.mouse.click(x + 200, y + 40, { button: 'right' })
    assert.ok(await choice('Copy').isDisabled())
    await page.keyboard.press('Escape')
    // Without mouse tracking, plain Ctrl+C only interrupts.
    await show('\x1b[?1003l')
    await offer('unwanted')
    await page.keyboard.press('Control+c')
    await received('\x03')
    assert.equal(await clipboard(), 'mine')
  }
  console.log('Each desktop copied selected and offered text only when the user asked')
  await open(false)
  assert.ok(await page.isHidden('#rail-ssh'))
  await open(true)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.waitForSelector('#ssh-start[data-state="connected"]')
  assert.ok(await page.isDisabled('#rail-ssh'))
  await page.locator('#recent-start .recent-open').filter({ hasText: 'projects' }).first().click()
  await page.waitForSelector('#tree .treeRow')
  const listings = () => page.evaluate(() => window.calls.filter((c) => c.args.op === 'ports').length)
  const portRequests = (action) =>
    page.evaluate(
      (action) =>
        window.calls
          .filter((c) => c.cmd === 'ports' && c.args.request.action === action)
          .map((c) => JSON.parse(JSON.stringify(c.args.request))),
      action,
    )
  const forwards = () =>
    page.locator('.port-row').evaluateAll((rows) =>
      rows.map((row) => {
        const text = (name) => row.querySelector(name)?.textContent ?? ''
        return [row.dataset.state, text('.port-mode'), text('.port-route'), text('.port-note')].join('|')
      }),
    )
  const candidates = () => page.locator('.port-found > span:first-child').allTextContents()
  const checked = () => page.locator('#ports-summary').getByText('Checked at', { exact: false }).waitFor()
  assert.equal(await listings(), 0)
  await page.click('#rail-ssh')
  await checked()
  // Skip a port that the host's own loopback cannot reach.
  assert.deepEqual(await candidates(), ['3000', '5173', '8080', '22'])
  assert.equal(await page.locator('.port-found').getByText('Other user').count(), 1)
  await capture('ssh-panel')
  await page.locator('.port-found').getByText('3000').click()
  await page.locator('.port-row').waitFor()
  assert.deepEqual(await forwards(), ['open|L|3000 → 127.0.0.1:3000|'])
  assert.deepEqual(await portRequests('open'), [{ action: 'open', mode: 'L', host: 3000 }])
  assert.deepEqual(await candidates(), ['5173', '8080', '22'])
  await page.click('.port-row [title="Copy Address"]')
  assert.equal(await clipboard(), '127.0.0.1:3000')
  await page.click('button.port-route')
  assert.equal((await portRequests('visit')).length, 1)
  // Only opening the panel and an explicit refresh ask the host again.
  assert.equal(await listings(), 1)
  await page.click('#ports-refresh')
  await checked()
  await page.click('#rail-ssh')
  await page.click('#rail-ssh')
  await checked()
  await page.keyboard.press('F5')
  await checked()
  assert.equal(await listings(), 4)

  await page.click('#port-add')
  await page.click('#port-r')
  assert.equal(await page.textContent('#port-from-label'), 'Port on this computer')
  assert.match(await page.textContent('#port-hint'), /Anyone signed in to rpi/)
  await page.fill('#port-from', '70000')
  await page.click('#port-submit')
  assert.equal((await portRequests('open')).length, 1)
  await page.fill('#port-from', '7000')
  await page.fill('#port-to', '9000')
  await capture('ssh-share')
  await page.click('#port-submit')
  await page.waitForFunction(() => !document.querySelector('#port-submit').disabled)
  // The user declined the native question. Keep the form and add nothing.
  assert.equal(await page.inputValue('#port-from'), '7000')
  assert.equal((await forwards()).length, 1)
  await page.evaluate(() => (window.sharePort = true))
  await page.press('#port-to', 'Enter')
  await page.waitForSelector('#port-form', { state: 'hidden' })
  assert.deepEqual((await portRequests('open')).at(-1), {
    action: 'open',
    mode: 'R',
    host: 9000,
    local: 7000,
  })
  assert.deepEqual((await forwards())[1], 'open|R|7000 → 127.0.0.1:9000|')
  assert.equal(await page.locator('.port-row[data-mode="R"] button.port-route').count(), 0)
  await page.click('#port-add')
  assert.equal(await page.getAttribute('#port-l', 'aria-pressed'), 'true')
  await page.evaluate(() => (window.refusePort = 'Port 4000 is in use on this computer.'))
  await page.fill('#port-from', '5432')
  await page.fill('#port-to', '4000')
  await page.press('#port-to', 'Enter')
  await page.locator('#message').getByText('Port 4000 is in use').waitFor()
  assert.equal(await page.inputValue('#port-to'), '4000')
  await page.click('#port-add')

  await page.evaluate(() => {
    Object.assign(window.ports[0], { open: false, note: 'The SSH connection for this port closed.' })
    window.notice({ action: 'ports', ports: structuredClone(window.ports) })
  })
  assert.equal(
    (await forwards())[0],
    'failed|L|3000 → 127.0.0.1:3000|The SSH connection for this port closed.',
  )
  await capture('ssh-ports')
  await page.click('.port-row [title="Try Again"]')
  await page.waitForSelector('.port-row[data-state="failed"]', { state: 'detached' })
  await page.evaluate(() => window.emit('disconnected', 'Interrupted'))
  await page.waitForSelector('#ssh-panel[data-state="offline"]')
  const closed = (await forwards()).map((row) => row.split('|')[0])
  assert.deepEqual(closed, ['waiting', 'waiting'])
  assert.ok(await page.isDisabled('#port-add'))
  assert.equal(await page.textContent('#ssh-link'), 'Reconnect')
  await page.click('#ssh-link')
  await page.waitForSelector('#ssh-panel[data-state="connected"]')
  await page.waitForFunction(() => document.querySelectorAll('.port-row[data-state="open"]').length === 2)
  assert.equal((await portRequests('pause')).length, 1)
  assert.deepEqual(await page.locator('#ssh-keep option').allTextContents(), [
    '30 minutes',
    '8 hours',
    '7 days',
  ])
  assert.equal(await page.inputValue('#ssh-keep'), '28800')
  await page.selectOption('#ssh-keep', '1800')
  await page.locator('#message').getByText('kept for 30 minutes', { exact: false }).waitFor()
  await page.evaluate(() => (window.refusePorts = 'unknown operation "ports"'))
  await page.click('#ports-refresh')
  await page.locator('#ports-summary').getByText('Update the remote service', { exact: false }).waitFor()
  await page.click('.port-row[data-mode="R"] [title^="Close Port"]')
  await page.waitForFunction(() => document.querySelectorAll('.port-row').length === 1)
  await palette('forward a port')
  await page.keyboard.press('Enter')
  await page.waitForSelector('#port-form')
  console.log('SSH ports opened, shared, failed, closed and resumed only on request')
  await open(true)
  await checkSessions(page, capture)
  await open(true)
  await checkTerminalPaths(page, capture)
  await open(true)
  await checkReader(page, capture)
  assert.deepEqual(errors, [])
  console.log('Settings, recent items, SSH browsing, file operations and transfer controls passed')
} catch (error) {
  if (page) {
    await capture('navigation-error')
    console.error(await page.evaluate(() => window.calls?.slice(-6)))
  }
  throw error
} finally {
  await browser.close()
  await server.close()
}
