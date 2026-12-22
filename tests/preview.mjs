import test from 'node:test'
import assert from 'node:assert/strict'
import { compileMarkdown, imageFile } from '../frontend/src/markdown.ts'

function walk(parts, tags = [], text = []) {
  for (const part of parts) {
    if (typeof part === 'string') text.push(part)
    else {
      tags.push(part.tag)
      assert.ok(Object.keys(part).every((key) => ['tag', 'parts', 'file', 'kind'].includes(key)))
      walk(part.parts, tags, text)
    }
  }
  return { tags, text: text.join('') }
}

test('headings, formatting, tasks, lists, code and tables use text and semantic tags', () => {
  const source = [
    '# An *example*',
    '',
    '- [x] **done**',
    '- [ ] later',
    '',
    '> A note',
    '',
    '| Field | Sample |',
    '| --- | --- |',
    '| A | &amp; |',
    '',
    '~~~ts',
    'if (a < b) return',
    '~~~',
  ].join('\n')
  const { tags, text } = walk(compileMarkdown(source, 'README.md'))
  for (const name of ['h1', 'em', 'ul', 'li', 'strong', 'blockquote', 'table', 'td', 'pre', 'code'])
    assert.ok(tags.includes(name))
  assert.ok(text.includes('☑ done') && text.includes('☐ later'))
  assert.match(text, /if \(a < b\) return/)
  assert.match(text, /SampleA&/)
})

test('raw HTML remains literal and document links have no URL attributes', () => {
  const source = [
    '<aside>Only text</aside>',
    '',
    '[External](https://example.invalid/next)',
    '![External image](https://example.invalid/a.png)',
    '',
    '<b>Inline</b> &lt;literal&gt;',
  ].join('\n')
  const parts = compileMarkdown(source, 'doc.md')
  const { tags, text } = walk(parts)
  assert.ok(tags.every((t) => ['code', 'span', 'p'].includes(t)))
  assert.ok(!JSON.stringify(parts).includes('example.invalid'))
  assert.ok(text.includes('<aside>Only text</aside>'))
  assert.ok(text.includes('<b>Inline</b> <literal>'))
})

test('only workspace-relative raster references are offered for manual loading', () => {
  assert.equal(imageFile('docs/start.md', './shots/ui.jpg'), 'docs/shots/ui.jpg')
  assert.equal(imageFile('docs/start.md', '../assets/icon.PNG'), 'assets/icon.PNG')
  const parts = JSON.stringify(compileMarkdown('![Test](../assets/icon.png)', 'docs/start.md'))
  assert.ok(parts.includes('assets/icon.png'))
  for (const path of [
    '../outside.png',
    '/.config/a.png',
    '//example.invalid/img.png',
    'https://example.invalid/img.png',
    'file:///tmp/example.png',
    'image.svg',
    'image.html',
    './.git/screenshot.png',
    'a\\b.png',
    'x.png?x=1',
  ])
    assert.equal(imageFile('README.md', path), undefined, path)
})

test('size, table expansion and node budgets bound Markdown preview', () => {
  for (const src of ['x'.repeat(256 * 1024 + 1), '| column '.repeat(200), '*a* '.repeat(4096)]) {
    assert.throws(() => compileMarkdown(src, 'test.md'), /preview budget/)
  }
})
