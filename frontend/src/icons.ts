import { type Entry, nameOf } from './client'
import { element, label } from './dom'

// Original line icons drawn on a 20-unit grid.
const paths: Record<string, string> = {
  copy: 'M7 7h10v10H7zM4 13H3V3h10v1',
  diff: 'M2 3h16v14H2zM10 3v14M4 10h4m4 0h4m-2-2v4',
  x: 'M5 5l10 10M15 5L5 15',
  minus: 'M3 10h14',
  plus: 'M10 3v14M3 10h14',
  square: 'M3 3h14v14H3z',
  left: 'M17 10H3m6-6l-6 6 6 6',
  right: 'M3 10h14m-6-6l6 6-6 6',
  up: 'M10 17V3M4 9l6-6 6 6',
  home: 'M2 9l8-7 8 7M4 8v9h4v-5h4v5h4V8',
  recent: 'M2 10a8 8 0 1 0 2-5L2 7M2 2v5h5M10 5v5l4 2',
  first: 'M4 4v12M16 4l-7 6 7 6',
  last: 'M16 4v12M4 4l7 6-7 6',
  expanded: 'M4 7l6 6 6-6',
  collapsed: 'M7 4l6 6-6 6',
  collapse: 'M5 2l5 5 5-5M5 18l5-5 5 5',
  code: 'M6 5l-5 5 5 5M14 5l5 5-5 5M12 2L8 18',
  search: 'M15 8.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM13 13l5 5',
  symlink: 'M7 7l4-4a4.25 4.25 0 0 1 6 6l-3 3M13 13l-4 4a4.25 4.25 0 0 1-6-6l3-3M7 13l6-6',
  folder: 'M2 16V4h6l2 2h8v10ZM2 8h16',
  newFolder: 'M10 16H2V4h6l2 2h8v4M2 8h16M14 11v7m-3.5-3.5h7',
  folderOpen: 'M1.5 16V4h6l2 2h7v3M1.5 16h15L19 9H4z',
  files: 'M11 5V2H2v12h4M7 6h7l4 4v8H7zM14 6v4h4',
  file: 'M4 2h8l4 4v12H4zM12 2v5h4M7 10h6M7 13h5',
  new: 'M9 18H3V2h9l4 4v3M11 2v5h5M14 11v7m-3.5-3.5h7',
  save: 'M2 2h12l4 4v12H2ZM6 2v6h7V2M6 18v-6h8v6',
  terminal: 'M1.5 4h17v12h-17zM5 7l3 3-3 3M11 13h4',
  terminalTabs:
    'M4.5 2h11M3 5h14q1.5 0 1.5 1.5V16q0 1.5-1.5 1.5H3Q1.5 17.5 1.5 16V6.5Q1.5 5 3 5ZM5 8.5l3 2.8-3 2.8M10.5 14h4',
  newTerminal: 'M17.5 10V4h-16v12H10M5 7l3 3-3 3M15.5 12v6M12.5 15h6',
  remote: 'M2 6h15m-4-4 4 4-4 4M18 14H3m4-4-4 4 4 4',
  side: 'M2 3h16v14H2zM8 3v14',
  panel: 'M2 3h16v14H2zM2 12h16',
  lock: 'M4 9h12v9H4zM6 9V6a4 4 0 1 1 8 0v3M10 12v2',
  palette: 'M10 2A8 8 0 1 0 10 18c4 0-1-5 3-5s5-1 5-4c0-4-4-7-8-7ZM6 8v.8M10 5.5v.8M14 7.5v.8M5 12v.8',
  git: 'M5 6v8M5 6a2 2 0 1 0 0-4 2 2 0 1 0 0 4ZM5 14a2 2 0 1 0 0 4 2 2 0 1 0 0-4ZM15 5a2 2 0 1 0 0 4 2 2 0 1 0 0-4ZM15 9c0 5-6 2-9 6',
  refresh: 'M17 8a7 7 0 0 0-13-2L2 8m0-5v5h5M3 12a7 7 0 0 0 13 2l2-2m0 5v-5h-5',
  hourglass: 'M4 2h12M4 18h12M5 2v4l4 4-4 4v4M15 2v4l-4 4 4 4v4',
  trash: 'M3 5h14M7 5V2h6v3M5 5l1 13h8l1-13M8 8v6M12 8v6',
  info: 'M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10 5v1m0 3v5',
  preview: 'M1.5 10Q10 -3 18.5 10 10 23 1.5 10ZM13 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  image: 'M2 3h16v14H2zM2 14l5-5 4 4 3-3 4 4M14 6v1',
  settings: 'M2 6h5m4 0h7M2 14h9m4 0h3M7 4h4v4H7zm4 8h4v4h-4z',
  check: 'M3 10l5 5 9-11',
}

export function icon(name: string, size = 15) {
  const ns = 'http://www.w3.org/2000/svg'
  const node = document.createElementNS(ns, 'svg')
  node.setAttribute('class', 'icon')
  node.setAttribute('viewBox', '0 0 20 20')
  node.setAttribute('width', String(size))
  node.setAttribute('height', String(size))
  node.setAttribute('aria-hidden', 'true')
  node.setAttribute('fill', 'none')
  node.setAttribute('stroke', 'currentColor')
  node.setAttribute('stroke-width', '1.4')
  node.setAttribute('stroke-linecap', 'round')
  node.setAttribute('stroke-linejoin', 'round')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', paths[name] || paths.file)
  node.append(path)
  return node
}

export function mark(size = 20) {
  const img = element('img', 'mark')
  img.src = new URL('../../src-tauri/icons/icon.svg', import.meta.url).href
  img.alt = ''
  img.width = img.height = size
  return img
}

export function bindIcons() {
  for (const item of document.querySelectorAll<HTMLElement>('[data-icon]')) {
    item.prepend(icon(item.dataset.icon!))
    if (item.title) item.setAttribute('aria-label', item.title)
  }
  for (const item of document.querySelectorAll<HTMLElement>('[data-mark]')) {
    item.replaceChildren(mark(Number(item.dataset.mark) || 22))
  }
}

const badges: Record<string, [string, string]> = {
  go: ['go', '#36adcd'],
  rs: ['R', '#e69169'],
  ts: ['TS', '#4e9ee8'],
  tsx: ['⚛', '#40a6dd'],
  js: ['JS', '#d9b432'],
  py: ['Py', '#6caddc'],
  jsx: ['⚛', '#42b3d7'],
  md: ['M↓', '#579cdc'],
  c: ['C', '#5995e3'],
  cpp: ['C⁺', '#5995e3'],
  java: ['J', '#dd865f'],
  html: ['<>', '#df7352'],
  css: ['#', '#5b9bef'],
  php: ['P', '#8c7bc7'],
  vue: ['V', '#48af83'],
  json: ['{ }', '#d8ab44'],
  jsonc: ['{ }', '#d8ab44'],
  yaml: ['#', '#c1789e'],
  yml: ['#', '#c1789e'],
}
export function entryIcon(item: Entry) {
  return item.symlink ? icon('symlink', 16) : item.blocked ? icon('lock', 15) : fileIcon(item.name)
}

export function markBlockedEntry(row: HTMLElement, item: Entry, path: string) {
  if (!item.blocked) return
  row.classList.add('blocked-entry')
  row.title = label(path) + (item.symlink ? ' · Symbolic link (not followed)' : ' · Special file')
  row.append(element('span', 'entry-kind', item.symlink ? 'Symlink' : 'Special'))
}

export function fileIcon(path: string) {
  const ext = nameOf(path).toLowerCase().split('.').pop()!
  if (Object.hasOwn(badges, ext)) {
    const [value, color] = badges[ext]
    const badge = element('span', 'fileicon', value)
    badge.style.color = color
    badge.style.fontSize = value.length === 1 ? '14px' : '11px'
    return badge
  }
  const [name, color] = /^(png|jpg|jpeg|gif|webp|bmp|svg|ico)$/.test(ext)
    ? ['image', '#c994d6']
    : /^(mod|toml|ini|env|conf|gitignore)$/.test(ext)
      ? ['settings', '#91afc1']
      : /^(sh|bash|zsh)$/.test(ext)
        ? ['terminal', '#7fc48a']
        : /^(lock)$/.test(ext)
          ? ['lock', '#c49d68']
          : ['file', '#99a7b7']
  const node = icon(name)
  node.style.color = color
  return node
}
