import assert from 'node:assert/strict'
import test from 'node:test'
import { controlCharacter, terminalKey } from '../frontend/src/ipad.ts'

test('the iPad accessory row honors application cursor mode and PTY control bytes', () => {
  for (const [index, key] of ['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].entries()) {
    assert.equal(terminalKey(key, false), '\x1b[' + 'ABCD'[index])
    assert.equal(terminalKey(key, true), '\x1bO' + 'ABCD'[index])
  }
  assert.equal(terminalKey('Escape', false), '\x1b')
  assert.equal(terminalKey('Tab', true), '\t')
  assert.equal(terminalKey('Outdent', false), '\x1b[Z')
  assert.equal(terminalKey('Interrupt', true), controlCharacter('c'))
  assert.equal(terminalKey('End of input', true), controlCharacter('D'))
  assert.equal(terminalKey('Clear', false), '\x0c')
  assert.equal(terminalKey('Undo', false), '')
  assert.equal(controlCharacter('A'), '\x01')
  assert.equal(controlCharacter('z'), '\x1a')
  assert.equal(controlCharacter('['), '\x1b')
  assert.equal(controlCharacter('\\'), '\x1c')
  assert.equal(controlCharacter(']'), '\x1d')
  assert.equal(controlCharacter(' '), '\0')
  assert.equal(controlCharacter('?'), '\x7f')
  for (const value of ['\u4e2d', 'xy', 'ß', '🙂', '3', 'Enter', '', '\n'])
    assert.equal(controlCharacter(value), '')
})

test('iPad channels keep the old workspace until a selection is accepted', async (t) => {
  const packets = []
  let reply
  const handler = {
    postMessage: async (text) => {
      packets.push(JSON.parse(text))
      return JSON.stringify(reply)
    },
  }
  globalThis.window = { webkit: { messageHandlers: { fairEdit: handler } } }
  t.after(() => {
    delete globalThis.window
  })
  const { Channel, invoke } = await import('../ipad/bridge.ts')
  const received = []
  function channel(name) {
    const events = new Channel()
    events.onmessage = ({ data }) => received.push([name, data])
    return events
  }
  function event(events, data, event = 'terminal') {
    window.fairEdit.receive(JSON.stringify({ channel: events.id, message: { event, data } }))
  }
  const home = channel('home')
  reply = { ok: '/home/me' }
  assert.equal(await invoke('connect_host', { events: home, picker: 1 }), reply.ok)
  assert.deepEqual(packets.at(-1), { command: 'connect_host', data: { events: home.id, picker: 1 } })
  const first = channel('first')
  reply = { ok: { session: 2, root: '/work', only: '', remote: 'me@server' } }
  await invoke('open_workspace', { events: first, mode: 'choose' })
  event(home, 'stale')
  event(first, 'a')
  const canceled = channel('canceled')
  reply = { ok: { pending: 5 } }
  await invoke('open_workspace', { events: canceled, mode: 'choose' })
  reply = { ok: null }
  await invoke('finish_workspace', { pending: 5, accept: false })
  event(first, 'b')
  event(canceled, 'stale')
  const next = channel('next')
  reply = { ok: { pending: 6 } }
  await invoke('open_workspace', { events: next, mode: 'choose' })
  reply = { ok: { session: 3, root: '/home/me', only: '', remote: 'me@server' } }
  await invoke('finish_workspace', { pending: 6, accept: true })
  event(first, 'stale')
  event(next, 'c')
  event(next, 'Session moved to another device.', 'disconnected')
  event(next, 'stale')
  assert.deepEqual(received, [
    ['first', 'a'],
    ['first', 'b'],
    ['next', 'c'],
    ['next', 'Session moved to another device.'],
  ])
  const history = await invoke('recent_entries')
  assert.deepEqual(
    history.entries.map((r) => r.root),
    ['/home/me', '/work'],
  )
  assert.deepEqual(history.machines, [])
  await invoke('forget_recent')
  assert.deepEqual((await invoke('recent_entries')).entries, [])
  reply = { error: 'Session moved to another device.' }
  await assert.rejects(
    invoke('open_workspace', { events: channel('failed'), mode: 'reconnect' }),
    (error) => error === reply.error,
  )
})
