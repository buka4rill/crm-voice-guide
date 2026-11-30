export interface StartedSession {
  sessionId: string
  liveViewUrl: string | null
}

export interface ToolResult {
  ok: boolean
  error?: string
  [k: string]: unknown
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    // Nest errors look like {"statusCode":503,"message":"..."}: show the message.
    const text = await res.text()
    let message = text
    try {
      const body = JSON.parse(text) as { message?: string | string[] }
      if (body.message) message = Array.isArray(body.message) ? body.message.join(', ') : body.message
    } catch {
      /* not JSON */
    }
    throw new Error(message || `Request failed (${res.status})`)
  }
  return res.json() as Promise<T>
}

export const api = {
  startSession: (owner: boolean) =>
    fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner }),
    }).then((r) => json<StartedSession>(r)),

  endSession: (id: string) =>
    fetch(`/api/sessions/${id}`, { method: 'DELETE', keepalive: true }).catch(() => undefined),

  realtimeToken: (sessionId: string) =>
    fetch('/api/realtime/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    }).then((r) =>
      json<{ clientSecret: string; model: string; transcription: Record<string, unknown> }>(r),
    ),

  runTool: (id: string, name: string, args: Record<string, unknown>) =>
    fetch(`/api/sessions/${id}/tools/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args }),
    }).then((r) => json<ToolResult>(r)),
}
