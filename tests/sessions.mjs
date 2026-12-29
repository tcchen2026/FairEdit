import assert from 'node:assert/strict'

export async function checkSessions(page, capture) {
  await page.waitForSelector('#sessions-home #sessions-refresh:enabled')
  await page.evaluate(() => {
    window.sessions = [
      { key: 7, root: '/home/pi/notes', only: 'draft.txt', remaining: 2, terminals: 0 },
      { key: 8, root: '/home/pi/projects', only: '', remaining: 1800, terminals: 2 },
      { key: 9, root: '/home/pi/service', only: '', remaining: 0, terminals: 0 },
    ]
    window.terminals = [
      { id: 15, panel: false },
      { id: 17, panel: true },
    ]
  })
  await page.click('#sessions-refresh')
  const rows = page.locator('#sessions-list button')
  await rows.first().getByText('Expires in 2s').waitFor()
  assert.match(await rows.nth(1).textContent(), /DetachedExpires in (30m 0s|29m 59s)/)
  assert.match(await rows.last().textContent(), /Connected/)
  await capture('active-sessions')
  await rows.first().getByText('Expired').waitFor()
  assert.ok(await rows.first().isDisabled())
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c.cmd === 'ssh_sessions').length), 2)

  await rows.nth(1).click()
  await page.locator('.terminal-page:visible').getByText('resumed-15').waitFor()
  await page.locator('#pty').getByText('resumed-17').waitFor()
  const modes = () =>
    page.evaluate(() => window.calls.filter((c) => c.cmd === 'open_workspace').map((c) => c.args.mode))
  assert.deepEqual(await modes(), ['choose'])
  assert.deepEqual(
    await page.evaluate(() => window.calls.find((c) => c.cmd === 'open_workspace').args.choice),
    { session: 8, file: false, path: '/home/pi/projects', picker: 1 },
  )

  const menu = page.locator('#popup')
  for (const target of ['SSH', 'Local']) {
    await page.click('[data-menu="File"]')
    await menu.getByText('New Window (' + target + ')').click()
  }
  await page.click('#endpoint')
  await menu.getByText('Open Another Window in SSH').click()
  await page.evaluate(() => {
    window.sessions[1].current = true
    window.sessions[1].remaining = 0
    window.partial = true
  })
  await page.click('#endpoint')
  await menu.getByText('Active Sessions…').click()
  await page.waitForSelector('#sessions-dialog[open]')
  assert.ok(await rows.nth(1).isDisabled())
  assert.match(await rows.nth(1).textContent(), /This window/)
  assert.match(await page.textContent('#sessions-status'), /Partial/)
  await rows.last().click()
  assert.deepEqual(
    await page.evaluate(() =>
      window.calls.filter((c) => c.cmd === 'new_window').map((c) => [!!c.args.ssh, c.args.selection || 0]),
    ),
    [
      [true, 0],
      [false, 0],
      [true, 0],
      [true, 9],
    ],
  )

  await page.click('#tree [title="index.ts"]')
  await page.waitForSelector('#tabs .active[title="index.ts"]')
  await page.keyboard.type('draft')
  await page.waitForSelector('#tabs [data-state=dirty]')
  await page.evaluate(() => {
    window.terminals = [
      { id: 17, panel: true },
      { id: 21, panel: false },
    ]
    window.emit('disconnected', 'Session moved to another device.')
  })
  const moved = page.locator('#link-message').getByText('Reconnect to switch back.', { exact: false })
  await moved.waitFor()
  await capture('moved-away')
  assert.ok(await page.isHidden('#cancel-retry'))
  await page.waitForTimeout(1250)
  assert.deepEqual(await modes(), ['choose'])
  await page.click('#retry-ssh')
  await page.waitForSelector('#endpoint[data-state=connected]')
  assert.deepEqual(await modes(), ['choose', 'reclaim'])
  await page.waitForSelector('#tabs .active[title="index.ts"][data-state=dirty]')
  assert.equal(await page.locator('#tabs .terminal-tab').count(), 1)
  await page.click('#tabs .terminal-tab')
  await page.locator('.terminal-page:visible').getByText('resumed-21').waitFor()
  assert.ok(
    await page.evaluate(() => !window.calls.some((c) => ['termClose', 'termStart'].includes(c.args.op))),
  )

  // If the laptop was asleep, the first automatic attempt learns of the switch.
  await page.evaluate(() => {
    window.movedWhileAsleep = true
    window.emit('disconnected', 'Connection closed')
  })
  await moved.waitFor()
  assert.ok(await page.isHidden('#cancel-retry'))
  assert.deepEqual(await modes(), ['choose', 'reclaim', 'reconnect'])
  await page.click('#retry-ssh')
  await page.waitForSelector('#endpoint[data-state=connected]')
  assert.deepEqual(await modes(), ['choose', 'reclaim', 'reconnect', 'reclaim'])
  // Choosing this session in a different host window reuses the old one.
  await page.click('#endpoint')
  await menu.getByText('Disconnect & Keep Session').click()
  await page.waitForSelector('#endpoint[data-state=offline]')
  await page.evaluate(() => window.notice({ action: 'selectSession', session: 1 }))
  assert.ok(await page.isVisible('#retry-ssh'))
  await page.evaluate(() => {
    const { session } = window.calls.findLast((c) => c.args.op === 'detach').args
    window.notice({ action: 'selectSession', session })
  })
  await page.waitForSelector('#endpoint[data-state=connected]')
  assert.deepEqual(await modes(), ['choose', 'reclaim', 'reconnect', 'reclaim', 'reclaim'])
  console.log('SSH sessions counted down without polling, restored PTYs and stopped retries after a switch')
}

export async function checkTerminalPaths(page, capture) {
  await page.locator('#recent-start .recent-open').filter({ hasText: 'projects' }).first().click()
  await page.waitForSelector('#tree .treeRow')
  await page.click('#rail-term')
  const shell = page.locator('.terminal-page:visible')
  await shell.getByText('shell-1 ready').waitFor()
  const output = async (text) => {
    await page.evaluate((text) => window.pty(1, '\x1b[2J\x1b[H' + text + '\r\n'), text)
    await shell.getByText(text.replace(/^\x1b\[\?1003h/, '')).waitFor()
  }
  const point = async (terminal) => {
    const { x, y } = await terminal.locator('.xterm-screen').boundingBox()
    await page.mouse.move(x + 15, y + 9)
  }
  const operations = () =>
    page.evaluate(() =>
      window.calls
        .filter((c) => ['inspectEntry', 'open', 'termInput'].includes(c.args.op))
        .map((c) => [c.args.op, c.args.args.path]),
    )
  const click = async () => {
    await page.mouse.down()
    await page.mouse.up()
  }
  const marked = page.locator('.xterm-screen.has-path:visible .terminal-path i')
  await output('src/main.ts:1:6')
  await point(shell)
  await click()
  assert.equal(await marked.count(), 0)
  await page.keyboard.down('Control')
  await marked.waitFor()
  await capture('terminal-path')
  await page.keyboard.up('Control')
  assert.equal(await marked.count(), 0)
  for (const outside of ['../other/a.ts', '/home/pi/projects2/main.ts', 'https://example.com/main.ts']) {
    await output(outside)
    await page.keyboard.down('Control')
    await point(shell)
    assert.equal(await marked.count(), 0)
    await click()
    await page.keyboard.up('Control')
  }
  await output('src')
  await page.keyboard.down('Control')
  await point(shell)
  await marked.waitFor()
  assert.deepEqual(await operations(), [])
  await click()
  await page.keyboard.up('Control')
  await page.waitForSelector('#tree [title="src"][aria-expanded=true]')

  await output('\x1b[?1003hsrc/main.ts:1:6')
  await page.keyboard.down('Control')
  await point(shell)
  await marked.waitFor()
  await click()
  await page.keyboard.up('Control')
  await page.waitForSelector('#tabs .active[title="src/main.ts"]')
  await page.locator('#position').getByText('Ln 1, Col 6').waitFor()
  await page.keyboard.type('edit')
  await page.waitForSelector('#tabs [data-state=dirty]')
  const expected = [
    ['inspectEntry', 'src'],
    ['inspectEntry', 'src/main.ts'],
    ['open', 'src/main.ts'],
  ]
  assert.deepEqual(await operations(), expected)
  await page.keyboard.press('Control+j')
  const panel = page.locator('#pty')
  await panel.getByText('shell-2 ready').waitFor()
  await page.evaluate(() => window.pty(2, '\x1b[2J\x1b[H/home/pi/projects/src/main.ts:1:2\r\n'))
  await panel.getByText('/home/pi/projects/src/main.ts').waitFor()
  await page.keyboard.down('Control')
  await point(panel)
  await marked.waitFor()
  await click()
  await page.keyboard.up('Control')
  await page.locator('#position').getByText('Ln 1, Col 2').waitFor()
  assert.ok(await page.isVisible('#tabs [data-state=dirty]'))
  assert.deepEqual(await operations(), expected)
  console.log('Ctrl+click stayed inside the SSH workspace and preserved drafts and terminal mouse input')
}
