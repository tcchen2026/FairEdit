// A page owns a character if that character starts in its byte interval.
// Compute both edges with the same rule so a split character appears once.
export const page = 64 << 10
export const wrap = 16 << 10

export function logName(path: string) {
  return /(?:\.log|(?:^|\/)(?:syslog|messages))(?:[.-]\d+)*$/i.test(path)
}

// Keep at least a fragment of context on both sides of a random jump.
// The first and last windows stay inside the file.
export function windowStart(position: number, size: number, bom: number, binary: boolean) {
  const unit = binary ? 16 : 4
  const center = Math.max(bom, Math.min(position - page / 2, size - page))
  return Math.ceil((center - bom) / unit) * unit + bom
}

// Reuse the intersection of the last window and the next tail. A burst
// larger than the window costs one bounded read, regardless of the gap.
export function tailWindow(size: number, bom: number, encoding: string, base: number, cached: Uint8Array) {
  const start = windowStart(size - 1, size, Math.min(bom, size), false)
  const offset = Math.max(Math.min(bom, size), start - (encoding.startsWith('UTF-') ? 4 : wrap))
  const end = base + cached.length
  const keep = base <= offset && end > offset && end <= size ? cached.subarray(offset - base) : null
  const from = keep ? end : offset
  return { start, offset, keep, from, length: size - from }
}
export type Row = { offset: number; text: string; ascii?: string; more?: boolean; bytes: number }
export const hex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, '0')
const bytesHex = Array.from({ length: 256 }, (_, i) => hex(i, 2))

function width(b: Uint8Array, i: number, charset: string) {
  const c = b[i]
  if (charset === 'UTF-8') return c < 192 ? 1 : c < 224 ? 2 : c < 240 ? 3 : 4
  if (charset === 'UTF-16LE' || charset === 'UTF-16BE') {
    const high = b[i + (charset === 'UTF-16LE' ? 1 : 0)]
    return high >= 0xd8 && high <= 0xdb ? 4 : 2
  }
  if (c < 128) return 1
  if (charset === 'GB18030') return c === 0x80 ? 1 : b[i + 1] >= 48 && b[i + 1] <= 57 ? 4 : 2
  if (charset === 'Shift_JIS') return c >= 161 && c <= 223 ? 1 : 2
  if (charset === 'Big5' || charset === 'EUC-KR') return 2
  if (charset === 'EUC-JP') return c === 143 ? 3 : 2
  return 1
}
function code(b: Uint8Array, i: number, encoding: string) {
  if (encoding === 'UTF-16BE') return b[i] * 256 + b[i + 1]
  if (encoding === 'UTF-16LE') return b[i + 1] * 256 + b[i]
  return b[i]
}

function edge(b: Uint8Array, i: number, encoding: string) {
  if (i <= 0 || i >= b.length) return Math.min(i, b.length)
  const unit = encoding.startsWith('UTF-16') ? 2 : 1
  if (encoding === 'UTF-8') {
    while (i < b.length && (b[i] & 192) === 128) i++
  } else if (unit === 2) {
    const u = code(b, i, encoding)
    if (u >= 0xdc00 && u <= 0xdfff) i += 2
  } else if (['GB18030', 'Shift_JIS', 'Big5', 'EUC-JP', 'EUC-KR'].includes(encoding)) {
    let j = Math.max(0, i - wrap)
    for (let k = i - 1; k >= j; k--) {
      if (b[k] < 0x30 || b[k] === 0x3f) {
        j = k + 1
        break
      }
    }
    while (j < i) j += width(b, j, encoding)
    i = j
  }
  if (code(b, i - unit, encoding) === 13 && code(b, i, encoding) === 10) i += unit
  return Math.min(i, b.length)
}
export function decodePage(raw: Uint8Array, offset: number, aligned: number, encoding: string): Row[] {
  const rows: Row[] = []
  if (encoding === 'Binary') {
    const content = raw.subarray(aligned - offset, aligned - offset + page)
    for (let i = 0; i < content.length; i += 16) {
      const chunk = Array.from(content.subarray(i, i + 16))
      rows.push({
        offset: aligned + i,
        bytes: chunk.length,
        text: chunk.map((v) => bytesHex[v]).join(' '),
        ascii: chunk.map((v) => (v >= 32 && v < 127 ? String.fromCharCode(v) : '.')).join(''),
      })
    }
    return rows
  }
  const unit = encoding.startsWith('UTF-16') ? 2 : 1
  const decoder = new TextDecoder(encoding, { ignoreBOM: true })
  const from = edge(raw, aligned - offset, encoding)
  const end = edge(raw, aligned - offset + page, encoding)
  const previous = code(raw, from - unit, encoding)
  let p = from,
    more = from > 0 && previous !== 13 && previous !== 10
  function push(i: number) {
    rows.push({
      offset: offset + p,
      bytes: i - p,
      text: i === p ? '' : decoder.decode(raw.subarray(p, i)),
      more,
    })
  }
  for (let i = from; i < end; ) {
    const c = code(raw, i, encoding)
    if (c === 10 || c === 13) {
      push(i)
      i += unit
      if (c === 13 && code(raw, i, encoding) === 10) i += unit
      p = i
      more = false
      continue
    }
    const n = width(raw, i, encoding)
    if (i + n - p > wrap) {
      push(i)
      p = i
      more = true
    }
    i += n
  }
  if (p < end) push(end)
  return rows
}

export function rowIndex(rows: readonly Row[], offset: number) {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid].offset <= offset) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}
