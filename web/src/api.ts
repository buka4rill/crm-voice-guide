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
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json() as Promise<T>
}

export const api = {
  startSession: () => fetch('/api/sessions', { method: 'POST' }).then((r) => json<StartedSession>(r)),

  endSession: (id: string) =>
    fetch(`/api/sessions/${id}`, { method: 'DELETE', keepalive: true }).catch(() => undefined),

  realtimeToken: () =>
    fetch('/api/realtime/token', { method: 'POST' }).then((r) =>
      json<{ clientSecret: string; model: string }>(r),
    ),

  runTool: (id: string, name: string, args: Record<string, unknown>) =>
    fetch(`/api/sessions/${id}/tools/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args }),
    }).then((r) => json<ToolResult>(r)),
}
