// Tokenize off the UI thread. This module never produces HTML or URL attributes.
import { marked, type MarkedToken, type Token, type Tokens } from 'marked'

type Tag =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'p'
  | 'pre'
  | 'code'
  | 'blockquote'
  | 'strong'
  | 'em'
  | 'del'
  | 'hr'
  | 'br'
  | 'ol'
  | 'ul'
  | 'li'
  | 'table'
  | 'thead'
  | 'tbody'
  | 'tr'
  | 'th'
  | 'td'
  | 'span'
export type Part = string | { tag: Tag; parts: Part[]; kind?: 'link' | 'image' | 'literal'; file?: string }
export type Result = { parts: Part[] } | { error: string }

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}
function plain(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9A-Fa-f]{1,6});/g, (all, key: string) => {
    if (!key.startsWith('#')) return entities[key]
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all
  })
}

// A relative image is an optional, user-initiated file request. Never pass
// document paths to the URL parser, browser resource loaders or native shell.
export function imageFile(document: string, ref: string) {
  if (ref.length > 4096 || /[:\\?#\u0000-\u001f\u007f]/.test(ref) || ref.startsWith('/')) return
  if (!/\.(png|jpe?g|bmp|webp|gif)$/i.test(ref)) return
  const parts = document.split('/').slice(0, -1)
  for (const dir of ref.split('/')) {
    if (dir === '.' || dir === '') continue
    if (dir === '..') {
      if (!parts.length) return
      parts.pop()
    } else parts.push(dir)
  }
  if (parts.includes('.git') || parts.includes('..')) return
  const path = parts.join('/')
  if (path.length <= 4096) return path
}

const limitMessage = 'This document exceeds the Markdown preview budget. Open the source to read it.'
export function compileMarkdown(text: string, path: string): Part[] {
  if (text.length > 256 * 1024 || new TextEncoder().encode(text).length > 256 * 1024)
    throw new Error(limitMessage)
  // A very wide table containing many short rows can expand substantially
  // when the lexer pads each row to its header width.
  let maxColumns = 0
  let tableLines = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('|')) continue
    tableLines++
    maxColumns = Math.max(maxColumns, line.split('|').length)
    if (maxColumns > 128 || maxColumns * tableLines > 16384) throw new Error(limitMessage)
  }
  let budget = 8000
  function count() {
    if (--budget < 0) throw new Error(limitMessage)
  }
  function group(tag: Tag, parts: Part[]): Part {
    count()
    return { tag, parts }
  }
  function walk(tokens: Token[], depth: number): Part[] {
    if (depth > 28) throw new Error(limitMessage)
    const out: Part[] = []
    const inner = (t: Token[]) => walk(t, depth + 1)
    const row = (cells: Tokens.TableCell[], tag: 'td' | 'th') =>
      group(
        'tr',
        cells.map((cell) => group(tag, inner(cell.tokens))),
      )
    for (const token of tokens as MarkedToken[]) {
      count()
      switch (token.type) {
        case 'space':
        case 'def':
          break
        case 'heading': {
          const tag = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[token.depth - 1] ?? 'h6'
          out.push(group(tag, inner(token.tokens)))
          break
        }
        case 'paragraph':
          out.push(group('p', inner(token.tokens)))
          break
        case 'blockquote':
          out.push(group('blockquote', inner(token.tokens)))
          break
        case 'strong':
        case 'em':
        case 'del':
          out.push(group(token.type, inner(token.tokens)))
          break
        case 'br':
        case 'hr':
          out.push(group(token.type, []))
          break
        case 'code':
          out.push(group('pre', [group('code', [token.text])]))
          break
        case 'codespan':
          out.push(group('code', [plain(token.text)]))
          break
        case 'list':
          out.push(group(token.ordered ? 'ol' : 'ul', inner(token.items)))
          break
        case 'list_item': {
          const parts = inner(token.tokens)
          if (token.task) parts.unshift(token.checked ? '☑ ' : '☐ ')
          out.push(group('li', parts))
          break
        }
        case 'table':
          out.push(
            group('table', [
              group('thead', [row(token.header, 'th')]),
              group(
                'tbody',
                token.rows.map((cells) => row(cells, 'td')),
              ),
            ]),
          )
          break
        case 'link':
          out.push({ tag: 'span', kind: 'link', parts: inner(token.tokens) })
          break
        case 'image':
          out.push({
            tag: 'span',
            kind: 'image',
            file: imageFile(path, token.href),
            parts: [plain(token.text) || 'Image'],
          })
          break
        case 'html':
          out.push({ tag: 'code', kind: 'literal', parts: [token.raw] })
          break
        case 'text':
          if ('tokens' in token && token.tokens) out.push(...inner(token.tokens))
          else out.push(plain(token.text))
          break
        case 'escape':
          out.push(plain(token.text))
          break
      }
    }
    return out
  }
  return walk(marked.lexer(text, { gfm: true }), 0)
}
