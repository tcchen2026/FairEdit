import test from 'node:test'
import assert from 'node:assert/strict'
import { decodePage, logName, page, wrap, rowIndex, tailWindow, windowStart } from '../frontend/src/rows.ts'

function pages(buf, encoding) {
  const result = []
  for (let i = 0; i < buf.length; i += page) {
    const off = Math.max(0, i - wrap)
    const rows = decodePage(buf.subarray(off, i + page + 4), off, i, encoding)
    for (const r of rows) result.push(r)
  }
  return result
}
function join(rows) {
  return rows.map((r, i) => (i && !r.more ? '\n' : '') + r.text).join('')
}
for (const encoding of ['UTF-8', 'UTF-16LE', 'UTF-16BE']) {
  for (const between of ['\u{1f310}', '\r\n', '\u20ac', '\n']) {
    test(encoding + ' page edge ' + JSON.stringify(between), () => {
      const unit = encoding === 'UTF-8' ? 1 : 2
      const content = 'a'.repeat(page / unit - 1) + between + 'end\n' + 'b'.repeat(wrap + 5)
      const buf = Buffer.from(content, unit === 1 ? 'utf8' : 'utf16le')
      if (encoding === 'UTF-16BE') buf.swap16()
      const rows = pages(buf, encoding)
      assert.ok(join(rows) === content.replaceAll('\r\n', '\n'))
      for (const r of rows) {
        assert.ok(Buffer.byteLength(r.text, unit === 1 ? 'utf8' : 'utf16le') <= wrap)
      }
    })
  }
}
test('DBCS lead byte at the end of the first page', () => {
  const raw = Buffer.concat([Buffer.alloc(page - 1, 65), Buffer.from([0xc4, 0xe3, 0xba, 0xc3])])
  assert.ok(join(pages(raw, 'GB18030')) === 'A'.repeat(page - 1) + '\u4f60\u597d')
})
test('each byte belongs to exactly one hex row', () => {
  const raw = Buffer.from(Array.from({ length: page + 17 }, (_, i) => i % 256))
  const rows = pages(raw, 'Binary')
  assert.equal(rows.length, page / 16 + 2)
  assert.equal(rows[0].text, '00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F')
  assert.equal(rows.at(-1).text, '10')
})

test('random access retains the requested byte, including an incomplete last row', () => {
  for (const size of [17, page - 1, page, page + 1, 3 * page + 7, 2 ** 40 + 33]) {
    for (const binary of [true, false]) {
      const bom = binary ? 0 : 3
      for (const position of [bom, Math.floor(size / 2), size - 1]) {
        const start = windowStart(position, size, bom, binary)
        assert.ok(start >= bom && start <= position && start + page > position)
        assert.equal((start - bom) % (binary ? 16 : 4), 0)
        if (position === size - 1) assert.ok(start + page >= size)
      }
    }
  }
})
test('byte lookup includes a line break in the preceding row', () => {
  const data = Buffer.from('a\r\nb\nlast')
  const rows = decodePage(data, 0, 0, 'UTF-8')
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 8].map((n) => rowIndex(rows, n)),
    [0, 0, 0, 1, 1, 2, 2],
  )
  assert.equal(rowIndex([], 0), -1)
})

test('log names match the basename and common rotation suffixes', () => {
  for (const name of ['app.log', 'dir/server.LOG.1', 'syslog', 'var/messages-20261229', 'a.log.2026-12-29'])
    assert.ok(logName(name), name)
  for (const name of ['app.log/data.txt', 'test.log.gz', 'othermessages', 'log.ts', 'analog'])
    assert.ok(!logName(name), name)
})

test('a tail reuses the overlap, skips a large gap and resets after truncation', () => {
  const end = 2 ** 40
  const first = tailWindow(end, 0, 'UTF-8', 0, new Uint8Array())
  assert.equal(first.from, end - page - 4)
  assert.equal(first.length, page + 4)
  const previous = new Uint8Array(first.length)
  const next = (size) => tailWindow(size, 0, 'UTF-8', first.offset, previous)
  assert.equal(next(end).length, 0)
  assert.equal(next(end + 7).length, 7)
  assert.equal(next(end + 7).from, end)
  assert.equal(next(end - 1).keep, null)
  assert.equal(next(0).length, 0)
  assert.equal(next(3).from, 0)
  assert.equal(next(3).length, 3)
  const burst = next(end + 100 * page)
  assert.equal(burst.keep, null)
  assert.equal(burst.length, page + 4)
})

test('incremental windows decode split characters and CRLF like one fresh read', () => {
  for (const encoding of ['UTF-8', 'UTF-16LE', 'UTF-16BE', 'GB18030']) {
    const utf16 = encoding.startsWith('UTF-16')
    const raw =
      encoding === 'GB18030'
        ? Buffer.concat([Buffer.alloc(2 * page, 65), Buffer.from([0xc4, 0xe3, 13, 10, 66])])
        : Buffer.from('A'.repeat(2 * page) + '\u{1f310}\r\nB', utf16 ? 'utf16le' : 'utf8')
    if (encoding === 'UTF-16BE') raw.swap16()
    let base = 0
    let cached = new Uint8Array()
    for (let size = raw.length - 10; size <= raw.length; size++) {
      const tail = tailWindow(size, 0, encoding, base, cached)
      if (base) assert.equal(tail.length, 1)
      cached = Buffer.concat([tail.keep ?? new Uint8Array(), raw.subarray(tail.from, size)])
      base = tail.offset
      const decoded = decodePage(cached, base, tail.start, encoding)
      assert.deepEqual(decoded, decodePage(raw.subarray(base, size), base, tail.start, encoding))
      if (size === raw.length)
        assert.ok(join(decoded).endsWith(encoding === 'GB18030' ? '\u4f60\nB' : '\u{1f310}\nB'))
    }
  }
})

import { FolderPages } from '../frontend/src/pages.ts'

test('directory history keeps at most three pages and one live cursor', () => {
  const pages = new FolderPages()
  const item = (n) => ({ entries: [{ name: String(n) }], cursor: n < 20 ? String(n) : '', skipped: 0 })
  pages.append(item(1))
  assert.equal(pages.previous, false)
  assert.equal(pages.next, true)
  for (let i = 2; i <= 20; i++) pages.append(item(i))
  assert.equal(pages.next, false)
  assert.equal(pages.move(-1), true)
  assert.equal(pages.number, 19)
  assert.equal(pages.current.entries[0].name, '19')
  assert.equal(pages.move(-1), true)
  assert.equal(pages.cursor, '')
  assert.equal(pages.move(-1), false)
  assert.equal(pages.move(1), true)
  assert.equal(pages.move(1), true)
  assert.equal(pages.next, false)
})
