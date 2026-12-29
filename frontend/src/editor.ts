import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/editor/editor.all.js'
import { getDefaultHoverDelegate } from 'monaco-editor/esm/vs/base/browser/ui/hover/hoverDelegateFactory.js'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import { FileInfo, nameOf } from './client'
import { themes, Theme } from './theme'
import { contextMenu, type Item } from './Menu'

import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/go/go.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/rust/rust.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/java/java.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/ini/ini.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js'

Object.assign(self, { MonacoEnvironment: { getWorker: () => new EditorWorker() } })
for (const theme of themes) {
  const light = theme === 'Mist'
  monaco.editor.defineTheme(theme, {
    base: light ? 'vs' : 'vs-dark',
    inherit: true,
    rules: light
      ? []
      : [
          { token: 'comment', foreground: '7b9c75' },
          { token: 'string', foreground: 'd9a784' },
          { token: 'keyword', foreground: '70aff0' },
          { token: 'number', foreground: 'b6d99c' },
          { token: 'type.identifier', foreground: '58c9b5' },
          { token: 'function', foreground: 'ecd99f' },
        ],
    colors: {
      'editor.background': light ? '#f4f5f6' : theme === 'Black' ? '#000000' : '#15171a',
      'editor.foreground': light ? '#27292e' : '#d4d8df',
      'editorLineNumber.foreground': light ? '#9299a0' : '#707782',
      'editorLineNumber.activeForeground': light ? '#162333' : '#e2e6eb',
      'editor.lineHighlightBackground': light ? '#e9ebef' : '#ffffff09',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': light ? '#aed5fa' : '#245784',
      'editorCursor.foreground': light ? '#166ac0' : '#78bdff',
      'scrollbar.shadow': '#00000000',
      'editorIndentGuide.background1': light ? '#d8dce0' : '#32353b',
    },
  })
}
monaco.languages.register({ id: 'json', extensions: ['.json', '.jsonc'] })
monaco.languages.setMonarchTokensProvider('json', {
  tokenizer: {
    root: [
      [/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'keyword'],
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/[-\d.eE+]+/, 'number'],
      [/true|false|null/, 'keyword'],
      [/\/\/.*$/, 'comment'],
    ],
  },
})
const languages: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  go: 'go',
  rs: 'rust',
  py: 'python',
  md: 'markdown',
  mdown: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  cpp: 'cpp',
  c: 'cpp',
  cc: 'cpp',
  h: 'cpp',
  hpp: 'cpp',
  yaml: 'yaml',
  yml: 'yaml',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  html: 'html',
  css: 'css',
  sql: 'sql',
  json: 'json',
  jsonc: 'json',
  toml: 'ini',
  ini: 'ini',
  xml: 'xml',
  svg: 'xml',
  java: 'java',
  mod: 'go',
  sum: 'plaintext',
}
function language(path: string) {
  const ext = nameOf(path).split('.').pop()!.toLowerCase()
  return Object.hasOwn(languages, ext) ? languages[ext] : 'plaintext'
}
export type Editor = monaco.editor.IStandaloneCodeEditor
export type Doc = FileInfo & {
  path: string
  model?: monaco.editor.ITextModel
  view?: monaco.editor.ICodeEditorViewState | null
  wordWrap?: 'on' | 'off'
  saved: number
  modified: boolean
  // A dirty tab displays a dot until saved or undone. Unkept tabs display R.
  kept?: 'K' | 'W'
  lastUse: number
  disk?: 'changed' | 'unknown'
  saving?: boolean
  anchor?: number
  // A paused log keeps its byte limit for browsing and search.
  follow?: boolean
  preview?: boolean
  previewTop?: number
}

export function retitle(model: monaco.editor.ITextModel, path: string) {
  monaco.editor.setModelLanguage(model, language(path))
}

export function createModel(path: string, text: string) {
  return monaco.editor.createModel(text, language(path))
}

export function makeEditor(host: HTMLElement, theme: Theme, menu: () => Item[]) {
  const editor = monaco.editor.create(host, {
    theme,
    model: null,
    automaticLayout: true,
    fontFamily: "'JetBrains Mono',monospace",
    fontSize: 14,
    fontLigatures: false,
    lineHeight: 22,
    tabSize: 4,
    detectIndentation: true,
    readOnly: true,
    minimap: { enabled: false },
    links: false,
    stickyScroll: { enabled: false },
    padding: { top: 10 },
    bracketPairColorization: { enabled: true },
    mouseWheelZoom: false,
    lineNumbersMinChars: 4,
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    scrollbar: { verticalScrollbarSize: 11, horizontalScrollbarSize: 11 },
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    overviewRulerBorder: false,
    contextmenu: false,
    copyWithSyntaxHighlighting: false,
    autoDetectHighContrast: false,
    dropIntoEditor: { enabled: false },
    wordBasedSuggestions: 'currentDocument',
  })
  // Capture before Monaco moves the primary cursor. A click in any selected
  // range must preserve every selection, including secondary cursors.
  host.addEventListener(
    'contextmenu',
    (e) => {
      if (!editor.getModel() || (e.target instanceof Element && e.target.closest('input,.overlayWidgets')))
        return
      e.preventDefault()
      e.stopPropagation()
      const pos = editor.getTargetAtClientPoint(e.clientX, e.clientY)?.position
      editor.focus()
      if (pos && !editor.getSelections()?.some((sel) => sel.containsPosition(pos))) editor.setPosition(pos)
      contextMenu(
        menu(),
        e.clientX,
        e.clientY,
        document.activeElement instanceof HTMLElement ? document.activeElement : host,
      )
    },
    true,
  )
  return editor
}
export function setTheme(theme: Theme) {
  monaco.editor.setTheme(theme)
}

// Only expose bundled editor actions with a useful standalone implementation.
// Keep these in the lazy editor chunk so opening the palette never loads Monaco.
const navigation = [
  'editor.action.jumpToBracket',
  'editor.action.selectToBracket',
  'editor.toggleFold',
  'editor.foldAll',
  'editor.unfoldAll',
]
const editing = [
  'editor.action.commentLine',
  'editor.action.blockComment',
  'editor.action.moveLinesUpAction',
  'editor.action.moveLinesDownAction',
  'editor.action.copyLinesUpAction',
  'editor.action.copyLinesDownAction',
  'editor.action.joinLines',
  'editor.action.sortLinesAscending',
  'editor.action.sortLinesDescending',
  'editor.action.removeDuplicateLines',
  'editor.action.trimTrailingWhitespace',
  'editor.action.transformToUppercase',
  'editor.action.transformToLowercase',
  'editor.action.transformToCamelcase',
  'editor.action.transformToSnakecase',
]

export function paletteItems(editor: Editor, readonly: boolean): Item[] {
  const model = editor.getModel()
  if (!model) return []
  const items: Item[] = []
  for (const id of readonly ? navigation : [...navigation, ...editing]) {
    const action = editor.getAction(id)
    if (!action?.isSupported()) continue
    items.push([
      action.label,
      () => {
        if (editor.getModel() !== model) return
        editor.focus()
        if (action.isSupported()) void action.run({})
      },
    ])
  }
  items.push([
    'Toggle Render Whitespace',
    () => {
      const visible = editor.getRawOptions().renderWhitespace === 'all'
      editor.updateOptions({ renderWhitespace: visible ? 'selection' : 'all' })
    },
  ])
  return items
}

// Both inputs are snapshots. The comparison cannot edit the live model or
// publish a save, even when the original document is writable.
export function compareWithDisk(
  host: HTMLElement,
  path: string,
  saved: string,
  draft: string,
  split: boolean,
) {
  // Monaco 0.55 replaces the shared hover factory with each new editor.
  // Bind the lazy defaults to the permanent editor before a disposable diff
  // can own them. Otherwise the first suggestion after closing it can fail.
  getDefaultHoverDelegate('mouse')
  getDefaultHoverDelegate('element')
  const viewer = monaco.editor.createDiffEditor(host, {
    automaticLayout: true,
    originalEditable: false,
    readOnly: true,
    renderSideBySide: split,
    useInlineViewWhenSpaceIsLimited: false,
    renderOverviewRuler: false,
    ignoreTrimWhitespace: false,
    maxComputationTime: 1200,
    hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 12 },
    links: false,
    contextmenu: false,
    minimap: { enabled: false },
    stickyScroll: { enabled: false },
    scrollBeyondLastLine: false,
    fontFamily: "'JetBrains Mono',monospace",
    fontSize: 14,
    lineHeight: 22,
    originalAriaLabel: 'Saved file',
    modifiedAriaLabel: 'Editor snapshot',
    dropIntoEditor: { enabled: false },
  })
  const original = createModel(path, saved)
  const modified = createModel(path, draft)
  viewer.setModel({ original, modified })
  return {
    focus: () => viewer.getModifiedEditor().focus(),
    layout: (split: boolean) => viewer.updateOptions({ renderSideBySide: split }),
    dispose() {
      viewer.setModel(null)
      viewer.dispose()
      original.dispose()
      modified.dispose()
    },
  }
}
export type DiskEditor = ReturnType<typeof compareWithDisk>
