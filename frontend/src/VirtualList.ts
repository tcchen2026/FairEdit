// Keep a bounded strip of real DOM nodes. Scrolling retains the rows still
// in view so focus and text selection survive small movements.
export class VirtualList<T> {
  private layer = document.createElement('div')
  private rows: readonly T[] = []
  private first = 0
  private end = 0
  private observer: ResizeObserver

  constructor(
    private view: HTMLElement,
    private height: number,
    private render: (row: T, index: number) => HTMLElement,
  ) {
    this.layer.className = 'rows'
    this.view.append(this.layer)
    this.view.addEventListener('scroll', this.draw)
    this.observer = new ResizeObserver(this.draw)
    this.observer.observe(this.view)
  }

  dispose() {
    this.observer.disconnect()
    this.view.removeEventListener('scroll', this.draw)
    this.layer.remove()
  }

  set(rows: readonly T[], height = this.height) {
    this.rows = rows
    this.height = height
    this.refresh()
  }

  refresh() {
    this.first = this.end = 0
    this.layer.replaceChildren()
    this.grow()
  }

  replace(index: number) {
    if (index >= this.first && index < this.end) {
      this.layer.children[index - this.first]?.replaceWith(this.row(index))
    }
  }

  grow() {
    this.layer.style.height = this.rows.length * this.height + 'px'
    this.draw()
  }

  reveal(index: number) {
    const y = index * this.height
    if (y < this.view.scrollTop) this.view.scrollTop = y
    if (y + this.height > this.view.scrollTop + this.view.clientHeight)
      this.view.scrollTop = y + this.height - this.view.clientHeight
    this.draw()
  }

  private row(index: number) {
    const node = this.render(this.rows[index], index)
    node.style.top = index * this.height + 'px'
    node.style.height = this.height + 'px'
    return node
  }

  private draw = () => {
    const viewport = this.view.clientHeight
    const first = Math.min(this.rows.length, Math.max(0, Math.floor(this.view.scrollTop / this.height) - 8))
    const end = Math.min(this.rows.length, first + Math.ceil(viewport / this.height) + 17)
    if (!viewport || (first === this.first && end === this.end)) return
    if (this.end <= first || this.first >= end) {
      this.layer.replaceChildren()
      this.first = this.end = first
    }
    while (this.first < first) {
      this.layer.firstElementChild?.remove()
      this.first++
    }
    while (this.end > end) {
      this.layer.lastElementChild?.remove()
      this.end--
    }
    while (this.first > first) this.layer.prepend(this.row(--this.first))
    const fragment = document.createDocumentFragment()
    while (this.end < end) fragment.append(this.row(this.end++))
    this.layer.append(fragment)
  }
}
