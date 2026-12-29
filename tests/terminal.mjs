import test from 'node:test'
import assert from 'node:assert/strict'
import { TerminalInput } from '../frontend/src/terminalInput.ts'
import { TerminalStreams } from '../frontend/src/terminalStreams.ts'
import { offeredText } from '../frontend/src/terminalClipboard.ts'
import { terminalPathAt, pathAtCell } from '../frontend/src/terminalPaths.ts'

test('terminal locations stay under the current workspace root', () => {
  const find = (text, at = 0, root = '/srv/project') =>
    terminalPathAt(text, at, root, (name) => name === 'src')
  for (const [text, path, line, column] of [
    ['src/main.ts:17:6:', 'src/main.ts', 17, 6],
    ['src/main.ts:17:6:message', 'src/main.ts', 17, 6],
    ['src/main.ts:17:message', 'src/main.ts', 17, 1],
    ['`src/main.ts:17:6`', 'src/main.ts', 17, 6],
    ['./src/main.ts(8,5)', 'src/main.ts', 8, 5],
    ['"/srv/project/data file.txt":3', 'data file.txt', 3, 1],
    ['"lib/app.py", line 7', 'lib/app.py', 7, 1],
    ['.env', '.env'],
    ['Makefile', 'Makefile'],
    ['src', 'src'],
    ['src/', 'src'],
    ['src/file.rs#L91', 'src/file.rs', 91, 1],
    ['a/\u5b50\u76ee\u5f55/\u7f16\u8bd1.py', 'a/\u5b50\u76ee\u5f55/\u7f16\u8bd1.py'],
  ]) {
    const start = 'see ('.length
    const hit = find('see (' + text + ')', start + 1)
    assert.ok(hit, text)
    assert.deepEqual([hit.path, hit.line, hit.column], [path, line, column], text)
  }
  assert.equal(find('foo.ts bar.js', 8).path, 'bar.js')
  assert.equal(find('foo.ts bar.js', 6), undefined)
  assert.equal(find('src/main.ts:17:message', 17), undefined)
  assert.equal(find('C:\\Src\\App\\main.c:3', 6, 'c:\\src\\app').path, 'main.c')
  assert.equal(find('foo\\main.c:3', 6, 'c:\\src\\app').path, 'foo/main.c')
  for (const text of [
    'hello',
    '127.0.0.1:3000',
    'localhost:8080',
    '../main.ts',
    './src/../../a.ts',
    'src/..',
    '/srv/project2/file.js',
    '/other/lib/a.ts',
    'C:\\Src\\App\\main.c',
    'https://example.com/src/a.ts',
    'file:///srv/project/a.ts',
    'ssh://srv/project/a.ts',
    '//example.com/file',
    '~/file.js',
    './.git/config',
    '.git/config',
    'src//file.c',
    'bad.ts:0:1',
    'bad.ts:1:0',
    'src/\u202etest.js',
    'src/a\u0000.ts',
    '$HOME/bad.ts',
  ]) {
    for (let i = 0; i < text.length; i++) assert.equal(find(text, i), undefined, text)
  }
  assert.equal(find('d:\\src\\app\\main.c', 11, 'c:\\src\\app'), undefined)
  assert.equal(find('..\\file.c', 5, 'c:\\src\\app'), undefined)
})

test('a wrapped terminal path maps wide and combining characters back to xterm columns', () => {
  const nav = { root: () => '/srv', known: () => false }
  const rows = [
    ['\u65e5', null, ' ', 's', 'r', 'c', '/', 'e\u0301'],
    ['\u4e2d', null, '.', 't', 's', ':', '2', ' '],
  ]
  const buffer = {
    getNullCell: () => ({}),
    getLine: (y) =>
      rows[y] && {
        isWrapped: y === 1,
        getCell: (i, c = {}) =>
          Object.assign(c, {
            getChars: () => rows[y][i],
            getWidth: () => (rows[y][i] === null ? 0 : rows[y][i + 1] === null ? 2 : 1),
            isInvisible: () => 0,
          }),
      },
  }
  const hit = pathAtCell(buffer, 8, 1, 1, nav)
  assert.deepEqual(hit, { path: 'src/e\u0301\u4e2d.ts', start: 3, end: 15, line: 2, column: 1 })
  assert.equal(pathAtCell(buffer, 8, 0, 2, nav), undefined)
})

function delayed() {
  const sent = []
  const errors = []
  const queue = new TerminalInput(
    (text) => {
      const batch = Promise.withResolvers()
      sent.push({ text, ...batch })
      return batch.promise
    },
    (msg) => errors.push(msg),
  )
  return { queue, sent, errors }
}

test('slow transport batches consecutive keystrokes in order', async () => {
  const { queue, sent } = delayed()
  for (const char of 'echo ready\r') queue.push(char)
  assert.equal(sent.length, 1)
  sent[0].resolve()
  await Promise.resolve()
  assert.deepEqual(
    sent.map((s) => s.text),
    ['e', 'cho ready\r'],
  )
  sent[1].resolve()
})

test('disconnect forgets queued input and isolates late acknowledgements', async () => {
  const { queue, sent, errors } = delayed()
  queue.push('previous')
  queue.push('discard this\r')
  queue.reset()
  queue.push('new')
  sent[0].reject(new Error('Old connection'))
  await Promise.resolve()
  queue.push('\r')
  assert.deepEqual(
    sent.map((s) => s.text),
    ['previous', 'new'],
  )
  assert.equal(errors.length, 0)
  sent[1].resolve()
  await Promise.resolve()
  assert.equal(sent[2].text, '\r')
  sent[2].resolve()
})

test('UTF-8 input budget and uncertain writes discard unsafe repeats', async () => {
  const { queue, sent, errors } = delayed()
  queue.push('\u20ac'.repeat(360000))
  assert.equal(sent.length, 0)
  assert.equal(errors.length, 1)
  queue.push('draft')
  queue.push('\r')
  sent[0].reject(new Error('Timeout'))
  await Promise.resolve()
  assert.equal(sent.length, 1)
  assert.equal(errors.length, 2)
})

test('out-of-order start replies route each early greeting to its own terminal', () => {
  const streams = new TerminalStreams()
  const a = [],
    b = []
  const first = (event) => a.push(event)
  const second = (event) => b.push(event)
  streams.begin(first)
  streams.begin(second)
  streams.deliver({ id: 4, chunk: 'first' })
  streams.deliver({ id: 5, chunk: 'second' })
  streams.attach(5, second)
  streams.deliver({ id: 4, chunk: 'next' })
  streams.deliver({ id: 5 })
  streams.attach(4, first)
  assert.deepEqual(
    a.map(({ chunk }) => chunk),
    ['first', 'next'],
  )
  assert.deepEqual(b, [{ id: 5, chunk: 'second' }, { id: 5 }])
  streams.release(4, first)
  streams.deliver({ id: 4, chunk: 'after close' })
  assert.equal(a.length, 2)
})

test('cancelled starts and late exits cannot reach a replacement view', () => {
  const streams = new TerminalStreams()
  const seen = []
  const old = () => assert.fail('A disposed view received output')
  const active = (event) => seen.push(event.id)
  streams.begin(old)
  streams.deliver({ id: 1, chunk: 'old' })
  streams.release(0, old)
  streams.begin(active)
  streams.attach(1, active)
  streams.release(1, old)
  streams.deliver({ id: 1, chunk: 'new' })
  assert.deepEqual(seen, [1])
})

test('a late exit does not take the greeting slot for a newly opened shell', () => {
  const streams = new TerminalStreams()
  const messages = []
  const first = () => assert.fail('disposed')
  const next = (event) => messages.push(event)
  streams.begin(first)
  streams.attach(1, first)
  streams.release(1, first, true)
  streams.begin(next)
  streams.deliver({ id: 1 })
  streams.deliver({ id: 2, chunk: 'greeting' })
  streams.attach(2, next)
  assert.deepEqual(messages, [{ id: 2, chunk: 'greeting' }])
})

test('the opening queue has a fixed size and stops when an early exit closes the tab', () => {
  const streams = new TerminalStreams()
  const seen = []
  const receiver = (event) => {
    seen.push(event)
    if (!event.chunk) streams.release(event.id, receiver)
  }
  streams.begin(receiver)
  for (let i = 0; i < 8; ++i) streams.deliver({ id: 2, chunk: 'data' })
  streams.deliver({ id: 2 })
  for (let i = 0; i < 100; ++i) streams.deliver({ id: 2, chunk: 'ignored' })
  streams.attach(2, receiver)
  assert.equal(seen.length, 9)
  assert.deepEqual(seen.at(-1), { id: 2 })
})

test('offered text drops control characters, queries and unusable requests', () => {
  const errors = []
  const read = (data) => offeredText(data, (msg) => errors.push(msg))
  const encode = (text) => Buffer.from(text).toString('base64')
  assert.equal(read('c;' + encode('caf\u00e9\t\u4f60\r\n')), 'caf\u00e9\t\u4f60\r\n')
  assert.equal(read(';' + encode('no target')), 'no target')
  assert.equal(read('c;' + encode('ls\x1b[201~\0\x07\x7f\x9b')), 'ls[201~')
  assert.equal(read('c;?'), undefined)
  for (const data of ['c;', 'c;!', 'c']) assert.equal(read(data), '')
  assert.equal(errors.length, 0)
  assert.equal(read('c;' + 'A'.repeat((1 << 20) + 4)), '')
  assert.equal(errors.length, 1)
})
