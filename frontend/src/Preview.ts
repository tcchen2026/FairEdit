import { rpc } from './client'
import { byId, element, report } from './dom'
import type { Doc } from './editor'
import MarkdownWorker from './markdown.worker?worker'
import type { Part, Result } from './markdown'
import { icon } from './icons'

const tags = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'pre',
  'code',
  'blockquote',
  'strong',
  'em',
  'del',
  'hr',
  'br',
  'ol',
  'ul',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'span',
])
type Raster = {
  format: string
  width: number
  height: number
  originalWidth: number
  originalHeight: number
  rgba: string
}

export function previewable(d?: Doc) {
  return !!d && (!!d.image || (!!d.model && /\.(md|mdown|markdown|mdx)$/i.test(d.path)))
}

function canvas(image: Raster) {
  const { width, height } = image
  const raw = atob(image.rgba)
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 2048 ||
    height > 2048 ||
    width * height > 1 << 20 ||
    raw.length !== width * height * 4
  )
    throw new Error('Invalid preview size.')
  const surface = element('canvas')
  surface.width = width
  surface.height = height
  const pixels = new Uint8ClampedArray(raw.length)
  for (let i = 0; i < raw.length; i++) pixels[i] = raw.charCodeAt(i)
  const context = surface.getContext('2d')
  if (!context) throw new Error('Canvas unavailable.')
  context.putImageData(new ImageData(pixels, width, height), 0, 0)
  return surface
}

export class Preview {
  private worker?: Worker
  private timer = 0
  private disposed = false
  private host = byId('preview')
  private inline = 0
  private area = element('div', 'preview-scroll')
  private scale?: (delta: number) => void

  constructor(
    private doc: Doc,
    private failed: (message: string) => void,
  ) {
    this.area.tabIndex = 0
    this.host.replaceChildren(this.area)
    this.area.append(element('p', 'preview-message', 'Preparing preview…'))
    if (doc.image) void this.raster()
    else this.markdown()
  }
  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.worker?.terminate()
    this.doc.previewTop = this.area.scrollTop
    this.host.replaceChildren()
  }
  focus() {
    this.area.focus({ preventScroll: true })
  }
  zoom(delta: number) {
    if (this.scale) this.scale(delta)
    else
      this.area.style.fontSize =
        Math.max(11, Math.min(30, delta ? parseFloat(getComputedStyle(this.area).fontSize) + delta : 15)) +
        'px'
  }

  private async raster() {
    try {
      const { path, version } = this.doc
      const image = await rpc<Raster>('previewImage', { path, version })
      if (this.disposed) return
      const view = canvas(image)
      const toolbar = element('div', 'preview-tools')
      const info = image.format.toUpperCase() + ' · ' + image.originalWidth + ' × ' + image.originalHeight
      const scaled = image.width !== image.originalWidth || image.height !== image.originalHeight
      const note = scaled ? ' · Preview ' + image.width + ' × ' + image.height : ''
      const level = element('button', '', 'Fit')
      level.title = 'Fit image to window'
      const minus = element('button', '', '−')
      minus.title = 'Zoom out'
      const plus = element('button', '', '+')
      plus.title = 'Zoom in'
      let factor = 0
      this.scale = (delta) => {
        const current = factor || view.getBoundingClientRect().width / image.width
        factor = delta ? Math.max(0.125, Math.min(8, current * (delta > 0 ? 1.25 : 0.8))) : 0
        view.style.width = factor ? Math.round(factor * image.width) + 'px' : ''
        view.classList.toggle('zoomed', !!factor)
        level.textContent = factor ? Math.round(100 * factor) + '%' : 'Fit'
      }
      level.onclick = () => this.scale?.(0)
      minus.onclick = () => this.scale?.(-1)
      plus.onclick = () => this.scale?.(1)
      view.onclick = () => this.scale?.(factor ? 0 : 1)
      toolbar.append(
        icon('image'),
        element('span', '', info + note),
        element('div', 'grow'),
        minus,
        level,
        plus,
      )
      this.host.prepend(toolbar)
      this.area.classList.add('picture')
      this.area.replaceChildren(view)
      this.area.scrollTop = this.doc.previewTop ?? 0
    } catch (e) {
      if (!this.disposed) this.failed(String(e))
    }
  }

  private markdown() {
    const model = this.doc.model
    const fail = () => this.failed('Preview stopped. This Markdown document is too large or complex.')
    if (!model || model.getValueLength() > 256 * 1024) {
      queueMicrotask(() => {
        if (!this.disposed) fail()
      })
      return
    }
    const worker = (this.worker = new MarkdownWorker())
    this.timer = window.setTimeout(fail, 1500)
    worker.onmessage = ({ data }: MessageEvent<Result>) => {
      if (this.disposed) return
      clearTimeout(this.timer)
      worker.terminate()
      if ('error' in data) {
        this.failed(data.error)
        return
      }
      try {
        const article = element('article', 'markdown')
        this.render(article, data.parts)
        this.area.replaceChildren(article)
        this.area.scrollTop = this.doc.previewTop ?? 0
      } catch {
        fail()
      }
    }
    worker.onerror = fail
    worker.postMessage({ text: model.getValue(), path: this.doc.path })
  }
  private render(parent: HTMLElement, parts: Part[]) {
    for (const part of parts) {
      if (typeof part === 'string') {
        parent.append(document.createTextNode(part))
        continue
      }
      // No HTML parser, URL attributes, inline styles or event handlers from
      // the document. Raw markup is shown as literal text.
      if (!tags.has(part.tag)) continue
      const node = element(part.tag)
      if (part.kind === 'link') {
        node.className = 'md-link'
        node.title = 'Links are disabled in previews'
      }
      if (part.kind === 'literal') node.className = 'md-literal'
      if (part.kind === 'image') {
        this.imageLink(node, part.file, part.parts.join(''))
      } else this.render(node, part.parts)
      parent.append(node)
    }
  }
  private imageLink(node: HTMLElement, file: string | undefined, alt: string) {
    node.className = 'md-image'
    if (!file) {
      node.append(icon('image'), element('span', '', alt))
      node.title = 'External or unsupported image'
      return
    }
    const button = element('button')
    button.title = 'Show image · ' + file
    button.append(icon('image'), element('span', '', alt), element('span', '', 'Show image'))
    button.onclick = async () => {
      if (this.inline >= 4) {
        report('Open more images separately in the Explorer.')
        return
      }
      this.inline++
      button.disabled = true
      try {
        const image = await rpc<Raster>('previewImage', { path: file })
        if (this.disposed) return
        const view = canvas(image)
        view.title = alt
        view.setAttribute('aria-label', alt)
        node.replaceChildren(view)
      } catch (e) {
        this.inline--
        if (!this.disposed) report(e)
        button.disabled = false
      }
    }
    node.append(button)
  }
}
