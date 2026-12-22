// The backend allows six PTYs. Always leave one place for the debug panel.
export const maxTerminalTabs = 5
export type Chunk = { id: number; chunk: string; sequence: number; truncated: boolean }
export type TerminalEvent = Chunk | { id: number }
type Receiver = (event: TerminalEvent) => void

// Events and RPC results use separate Tauri channels. Buffer at most one
// credit window per pending shell until the start or resume result identifies it.
export class TerminalStreams {
  private opening = new Set<Receiver>()
  private routes = new Map<number, Receiver>()
  private early = new Map<number, TerminalEvent[]>()
  private closing: number[] = []

  begin(receiver: Receiver) {
    this.opening.add(receiver)
  }

  attach(id: number, receiver: Receiver) {
    if (!this.opening.delete(receiver) || this.routes.has(id)) throw new Error('Invalid terminal identity.')
    this.routes.set(id, receiver)
    const events = this.early.get(id) ?? []
    this.early.delete(id)
    if (!this.opening.size) this.early.clear()
    for (const event of events) {
      if (this.routes.get(id) !== receiver) break
      receiver(event)
    }
  }

  release(id: number, receiver: Receiver, close = false) {
    if (this.routes.get(id) === receiver) this.routes.delete(id)
    if (close && id) {
      // The local server can still have output queued for a disposed view.
      this.closing.push(id)
      if (this.closing.length > maxTerminalTabs + 1) this.closing.shift()
    }
    this.opening.delete(receiver)
    if (!this.opening.size) this.early.clear()
  }

  deliver(event: TerminalEvent) {
    const receiver = this.routes.get(event.id)
    if (receiver) return receiver(event)
    if (!this.opening.size || this.closing.includes(event.id)) return
    let queue = this.early.get(event.id)
    if (!queue) {
      if (this.early.size >= this.opening.size) return
      this.early.set(event.id, (queue = []))
    }
    // Up to eight output chunks and one exit notification.
    if (queue.length < 9) queue.push(event)
  }
}
