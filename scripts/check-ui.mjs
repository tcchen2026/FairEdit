// Check the files Tauri embeds, including lazy imports and both worker bundles.
// The browser enforces the policy. These checks catch build regressions early.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const { security } = JSON.parse(read('src-tauri/tauri.conf.json')).app
const { csp } = security
for (const key of ['default-src', 'script-src-attr', 'object-src', 'base-uri', 'frame-src', 'form-action'])
  assert.equal(csp[key], "'none'", key)
for (const key of ['script-src', 'worker-src']) assert.equal(csp[key], "'self'", key)
assert.equal(csp['script-src-elem'], undefined)
assert.equal(csp['connect-src'], 'ipc: https://ipc.localhost')

const ipad = process.argv.includes('--ipad')
const output = ipad ? 'ipad/generated/Web' : 'dist'
const html = read(output + '/index.html')
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
assert.equal(scripts.length, 1, 'Expected a single packaged module entry')
assert.match(scripts[0][1], /\ssrc="\/assets\/[\w.-]+\.js"/)
assert.equal(scripts[0][2].trim(), '', 'Inline script in the packaged document')
assert.doesNotMatch(html, /\son[a-z]+\s*=|\b(?:src|href|action)\s*=\s*["']?\s*javascript:/i)

const files = readdirSync(new URL('../' + output + '/assets/', import.meta.url)).filter((file) =>
  file.endsWith('.js'),
)
const workers = new Set()
function checkScript(file, source) {
  const script = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  const worker = file.includes('.worker-')
  function check(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression
      const arg = node.arguments?.[0]
      if (ts.isIdentifier(callee)) {
        const name = callee.text
        if (name === 'eval' || name === 'Function' || name === 'importScripts')
          assert.fail(file + ': unexpected dynamic code in ' + name)
        if (name === 'Worker' && arg && ts.isStringLiteral(arg)) workers.add(arg.text)
      }
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        assert.ok(!worker && arg && ts.isStringLiteral(arg), file + ': unexpected dynamic import')
        assert.ok(arg.text.startsWith('./') && files.includes(arg.text.slice(2)), file + ': unbundled import')
      }
    }
    ts.forEachChild(node, check)
  }
  check(script)
}
for (const file of files) {
  const source = read(output + '/assets/' + file)
  if (ipad) assert.ok(!source.includes('__TAURI_INTERNALS__'), 'Desktop IPC bundled into iPad')
  checkScript(file, source)
}
checkScript('browser.js', read('src-tauri/src/browser.js'))
for (const name of ['editor', 'markdown']) {
  const file = files.find((f) => f.startsWith(name + '.worker-'))
  assert.ok(file && workers.has('/assets/' + file), name + ' needs its own bundled worker')
}
console.log('Checked the page policy and ' + files.length + ' packaged scripts, including both workers.')
