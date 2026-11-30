type Level = 'debug' | 'info' | 'warn' | 'error'

interface ClientEvent {
  ts: string
  level: Level
  event: string
  [k: string]: unknown
}

const FLUSH_INTERVAL_MS = 2000
const FLUSH_AT = 25

/**
 * Records what happens in the voice conversation (which runs browser <-> OpenAI
 * and never touches our server) and ships it to the server in small batches,
 * where it's written to logs/conversations/<date>/<sessionId>.jsonl.
 * Logging is best-effort: a failed send never interrupts the conversation.
 */
export class ConversationLog {
  private queue: ClientEvent[] = []
  private timer: number
  private readonly url: string

  constructor(sessionId: string) {
    this.url = `/api/sessions/${sessionId}/events`
    this.timer = window.setInterval(() => void this.flush(), FLUSH_INTERVAL_MS)
  }

  info(event: string, data: Record<string, unknown> = {}) {
    this.push('info', event, data)
  }
  warn(event: string, data: Record<string, unknown> = {}) {
    this.push('warn', event, data)
  }
  error(event: string, data: Record<string, unknown> = {}) {
    this.push('error', event, data)
  }

  /** Final flush; uses sendBeacon so it survives the tab closing. */
  close() {
    window.clearInterval(this.timer)
    if (!this.queue.length) return
    const body = JSON.stringify({ events: this.queue.splice(0), sentAt: new Date().toISOString() })
    const sent = navigator.sendBeacon?.(this.url, new Blob([body], { type: 'application/json' }))
    if (!sent) void fetch(this.url, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => undefined)
  }

  private push(level: Level, event: string, data: Record<string, unknown>) {
    this.queue.push({ ts: new Date().toISOString(), level, event, ...data })
    if (this.queue.length >= FLUSH_AT) void this.flush()
  }

  private async flush() {
    if (!this.queue.length) return
    const events = this.queue.splice(0)
    try {
      await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // sentAt lets the server correct for this computer's clock being off.
        body: JSON.stringify({ events, sentAt: new Date().toISOString() }),
      })
    } catch {
      /* best-effort; drop on network failure rather than grow unbounded */
    }
  }
}
