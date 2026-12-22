import type { Page } from './client'

// The backend cursor only advances. Keep the last three pages so stepping
// back does not consume a cursor or require rereading an entire directory.
export class FolderPages {
  private pages: Page[] = []
  private first = 1
  private index = 0
  loading = false
  error = ''

  get current(): Page {
    return this.pages[this.index] ?? { entries: [], cursor: '', skipped: 0 }
  }
  get number() {
    return this.first + this.index
  }
  get cursor() {
    return this.pages.at(-1)?.cursor ?? ''
  }
  get paged() {
    return this.pages.length > 1 || !!this.cursor
  }
  get previous() {
    return this.index > 0
  }
  get next() {
    return this.index + 1 < this.pages.length || !!this.cursor
  }

  move(delta: -1 | 1) {
    if (!this.pages[this.index + delta]) return false
    this.index += delta
    return true
  }

  append(page: Page) {
    if (this.pages.length === 3) {
      this.pages.shift()
      this.first++
    }
    this.pages.push(page)
    this.index = this.pages.length - 1
    this.error = ''
  }
}
