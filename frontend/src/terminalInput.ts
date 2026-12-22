// Serialize PTY writes. Keep at most one bounded batch waiting behind the
// current round trip, even if the server stops reading.
const maxInput = 1 << 20
const encoder = new TextEncoder()
export class TerminalInput {
  private epoch = 0
  private waiting = ''
  private bytes = 0
  private busy = false

  private readonly send: (text: string) => Promise<void>
  private readonly failed: (message: unknown) => void
  constructor(send: (text: string) => Promise<void>, failed: (message: unknown) => void) {
    this.send = send
    this.failed = failed
  }

  reset() {
    this.epoch++
    this.busy = false
    this.waiting = ''
    this.bytes = 0
  }

  push(text: string) {
    if (!text) return
    const size = text.length > maxInput ? text.length : encoder.encode(text).length
    if (this.bytes + size > maxInput) {
      this.failed('Terminal input exceeds the 1 MiB queue. Check the command line before continuing.')
      return
    }
    this.waiting += text
    this.bytes += size
    if (!this.busy) void this.flush(this.epoch)
  }

  private async flush(epoch: number) {
    this.busy = true
    while (epoch === this.epoch && this.waiting) {
      const text = this.waiting
      this.waiting = ''
      this.bytes = 0
      try {
        await this.send(text)
      } catch (error) {
        if (epoch === this.epoch) {
          this.reset()
          this.failed(error)
        }
        return
      }
    }
    if (epoch === this.epoch) this.busy = false
  }
}
