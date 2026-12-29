import assert from 'node:assert/strict'

// The remote log is virtual. Only materialize bytes in the requested range.
export async function checkReader(page, capture) {
  const size = 100 << 20
  await page.waitForSelector('#ssh-start[data-state="connected"]')
  await page.evaluate((size) => {
    window.addFiles(['app.LOG', 'events.txt', 'other.txt', 'binary.log'])
    const log = (window.log = { size, suffix: '\nORIGINAL-END\n', reads: [], checks: 0 })
    window.readerRequest = async (op, args) => {
      const info = { version: 'v' + log.size, size: String(log.size) }
      if (op === 'open') {
        const binary = args.path === 'binary.log'
        return {
          ...info,
          readonly: true,
          mode: binary ? 'hex' : 'viewer',
          encoding: binary ? 'Binary' : 'UTF-8',
          bom: 0,
          logHint: args.logHint && args.path === 'events.txt',
        }
      }
      if (op === 'stat') {
        log.checks++
        if (log.fail) throw new Error('File unavailable')
        return info
      }
      if (op === 'findInFile') {
        log.search = args
        return { match: 0, length: args.query.length }
      }
      log.reads.push(args)
      if (args.length > 65544 || args.offset + args.length > log.size) throw new Error('Unbounded read')
      const line = '2026-12-29 09:10:11 INFO processing batch\n'
      const { offset, length } = args
      const at = offset % line.length
      const text = line.repeat(Math.ceil((length + at) / line.length)).slice(at)
      const from = log.size - log.suffix.length
      const bytes = (
        text.slice(0, Math.max(0, from - offset)) + log.suffix.slice(Math.max(0, offset - from))
      ).slice(0, length)
      if (log.hold) await new Promise((resolve) => (log.release = resolve))
      return { bytes: btoa(bytes), offset: String(offset) }
    }
  }, size)
  await page.locator('#recent-start .recent-open').filter({ hasText: 'projects' }).first().click()
  const open = (name) => page.locator('#tree .treeRow[title="' + name + '"]').click()
  const viewer = page.locator('.readerContent')
  const follow = page.getByRole('button', { name: 'Follow End' })
  const visible = (text) => viewer.getByText(text, { exact: true }).waitFor()
  const reads = () => page.evaluate(() => window.log.reads)
  const append = (text) =>
    page.evaluate((text) => {
      window.log.size += text.length
      window.log.suffix += text
    }, text)
  await open('app.LOG')
  await visible('ORIGINAL-END')
  assert.equal(await follow.getAttribute('aria-pressed'), 'true')
  assert.equal((await reads()).length, 1)
  assert.equal((await reads())[0].offset, size - 65540)
  await capture('follow-end')
  await page.setViewportSize({ width: 760, height: 480 })
  await page.waitForFunction(() => {
    const view = document.querySelector('.readerContent')
    return view.clientHeight + view.scrollTop >= view.scrollHeight - 1
  })
  assert.equal(await follow.getAttribute('aria-pressed'), 'true')
  await capture('follow-small')
  await page.setViewportSize({ width: 1150, height: 720 })
  await append('delta\n')
  await visible('delta')
  assert.deepEqual((await reads())[1], { path: 'app.LOG', offset: size, length: 6, appendLimit: size + 6 })
  await page.evaluate(() => (window.log.hold = true))
  await append('in-flight\n')
  await page.waitForFunction(() => !!window.log.release)
  await viewer.press('PageUp')
  await page.waitForSelector('.follow[aria-pressed="false"]')
  await page.evaluate(() => {
    window.log.hold = false
    window.log.release()
  })
  await viewer.press('Control+Home')
  await viewer.getByText('2026-12-29 09:10:11 INFO processing batch').first().waitFor()
  assert.equal((await reads()).at(-1).appendLimit, size + 6)
  assert.equal(await page.textContent('#position'), 'Offset 0')
  await viewer.press('Control+End')
  await visible('in-flight')
  await page.keyboard.press('Control+f')
  const find = page.getByPlaceholder('Find text')
  await find.fill('2026')
  await find.press('Enter')
  await viewer.locator('mark').first().waitFor()
  assert.equal(await follow.getAttribute('aria-pressed'), 'false')
  assert.equal(await page.evaluate(() => window.log.search.appendLimit), size + 16)
  await capture('paused-log')
  await follow.click()
  await visible('in-flight')
  await page.evaluate(() => Object.assign(window.log, { size: 0, suffix: '' }))
  await page.locator('#size').getByText('0 B', { exact: true }).waitFor()
  assert.equal(await viewer.locator('.dataRow').count(), 0)
  await append('new-file\n')
  await visible('new-file')
  assert.equal((await reads()).at(-1).offset, 0)
  const count = (await reads()).length
  await page.evaluate(() => (window.log.suffix = 'replaced\n'))
  const checks = await page.evaluate(() => window.log.checks)
  await page.waitForFunction((n) => window.log.checks > n, checks)
  assert.equal((await reads()).length, count)
  await visible('new-file')
  // Seeing a smaller size invalidates the old prefix immediately. Even a
  // disconnect during that read must not let the old bytes return.
  await page.evaluate(() => Object.assign(window.log, { hold: true, release: null, size: 3, suffix: 'ab\n' }))
  await page.waitForFunction(() => !!window.log.release)
  await page.evaluate(() => {
    window.emit('disconnected', 'Interrupted read')
    Object.assign(window.log, { hold: false, size: 9, suffix: 'new-data\n' })
    window.log.release()
  })
  await page.click('#retry-ssh')
  await visible('new-data')
  assert.equal((await reads()).at(-1).length, 9)
  await page.evaluate(() => window.emit('disconnected', 'Interrupted'))
  await page.evaluate((size) => Object.assign(window.log, { size, suffix: '\nRECONNECTED\n' }), size)
  await page.click('#retry-ssh')
  await visible('RECONNECTED')
  assert.match(await page.textContent('.follow-note'), /^Skipped /)
  assert.equal((await reads()).at(-1).offset, size - 65540)
  await page.evaluate(() => (window.log.fail = true))
  await page.locator('.follow-note').getByText('Retrying…').waitFor()
  await visible('RECONNECTED')
  await page.evaluate(() => (window.log.fail = false))
  await append('after-retry\n')
  await visible('after-retry')
  assert.equal(await page.textContent('.follow-note'), '')
  await viewer.hover()
  await page.mouse.wheel(0, -200)
  await page.waitForSelector('.follow[aria-pressed="false"]')
  const paused = await reads()
  await append('while-paused\n')
  await page.keyboard.press('F5')
  assert.deepEqual(await reads(), paused)
  assert.equal(await page.locator('#crumbs .warning').count(), 0)
  await open('other.txt')
  await page.waitForSelector('.follow[aria-pressed="false"]')
  await page.waitForFunction(() => window.log.reads.at(-1).path === 'other.txt')
  assert.equal((await reads()).at(-1).version, 'v' + (size + 25))
  assert.equal((await reads()).at(-1).offset, 0)
  await follow.click()
  await visible('while-paused')
  await page.evaluate(() => Object.assign(window.log, { hold: true, release: null }))
  await open('events.txt')
  await page.waitForFunction(() => !!window.log.release)
  assert.equal((await reads()).at(-1).path, 'events.txt')
  assert.equal(await follow.getAttribute('aria-pressed'), 'true')
  await follow.click()
  await page.evaluate(() => {
    window.log.hold = false
    window.log.release()
  })
  await visible('RECONNECTED')
  assert.equal(await follow.getAttribute('aria-pressed'), 'false')
  await open('binary.log')
  await page.waitForSelector('.hexTitle')
  assert.equal(await follow.count(), 0)
  // Opening a match at byte zero takes precedence over the filename hint.
  await page.keyboard.press('Control+Shift+f')
  await page.fill('#query', '2026')
  await page.waitForFunction(() => window.calls.some((c) => c.args.op === 'search'))
  await page.evaluate(() => {
    const { token } = window.calls.findLast((c) => c.args.op === 'search').args.args
    const hit = { path: 'result.log', line: 1, offset: 0, length: 4 }
    window.emit('search', { token, done: true, items: [hit], scanned: 1 })
  })
  await page.locator('#results .hit').click()
  assert.equal(await viewer.locator('mark').textContent(), '2026')
  assert.equal(await follow.getAttribute('aria-pressed'), 'false')
  assert.equal((await reads()).at(-1).offset, 0)
  console.log('Large log followed bounded deltas, paused, searched, reset on truncation and resumed over SSH')
}
