import { useCallback, useEffect, useMemo, useState } from 'react'
import './logs.css'

interface Summary {
  date: string
  id: string
  startedAt: string | null
  durationMs: number | null
  owner: boolean | null
  region: string | null
  browser: string | null
  userTurns: number
  toolCalls: number
  toolErrors: number
  saves: number
  interruptions: number
  errors: number
  tokens: number
  avgLatencyMs: number | null
  maxLatencyMs: number | null
  endReason: string | null
  firstUserText: string | null
}

type Ev = Record<string, unknown> & { ts: string; event: string; level?: string }

const PW_KEY = 'logs-password'

function readPw(): string {
  try {
    return sessionStorage.getItem(PW_KEY) ?? ''
  } catch {
    return ''
  }
}

async function get<T>(path: string, pw: string): Promise<T> {
  const r = await fetch(path, { headers: { 'x-logs-password': pw } })
  if (!r.ok) {
    let msg = `Request failed (${r.status})`
    try {
      msg = ((await r.json()) as { message?: string }).message ?? msg
    } catch {
      /* not JSON */
    }
    if (r.status === 404 && path.endsWith('/sessions')) msg = 'The log viewer is not enabled on this server.'
    throw Object.assign(new Error(msg), { status: r.status })
  }
  return r.json() as Promise<T>
}

const fmtTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–'
const fmtDur = (ms: number | null) => (ms == null ? '–' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`)
const fmtMs = (ms: number | null) => (ms == null ? '–' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

export default function LogsApp() {
  const [pw, setPw] = useState(readPw)
  const [authed, setAuthed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessions, setSessions] = useState<Summary[] | null>(null)
  const [selected, setSelected] = useState<{ date: string; id: string } | null>(() => fromHash())
  const [who, setWho] = useState<'all' | 'visitors' | 'owner'>('all')
  const [problemsOnly, setProblemsOnly] = useState(false)

  const load = useCallback(async (password: string) => {
    setError(null)
    try {
      setSessions(await get<Summary[]>('/api/logs/sessions?days=30', password))
      setAuthed(true)
      try {
        sessionStorage.setItem(PW_KEY, password)
      } catch {
        /* storage unavailable: fine, just ask again next time */
      }
    } catch (e) {
      setAuthed(false)
      setError((e as Error).message)
      try {
        sessionStorage.removeItem(PW_KEY)
      } catch {
        /* ignore */
      }
    }
  }, [])

  useEffect(() => {
    if (pw) void load(pw)
    // only on first load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onHash = () => setSelected(fromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const visible = useMemo(
    () =>
      (sessions ?? []).filter(
        (s) =>
          (who === 'all' || (who === 'owner' ? s.owner === true : s.owner !== true)) &&
          (!problemsOnly || s.toolErrors > 0 || s.errors > 0 || (s.maxLatencyMs ?? 0) > 3000),
      ),
    [sessions, who, problemsOnly],
  )

  if (!authed) {
    return (
      <div className="lg-login">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void load(pw)
          }}
        >
          <h1>Conversation logs</h1>
          <p>Enter the log viewer password.</p>
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus placeholder="Password" />
          <button type="submit" disabled={!pw}>
            Open logs
          </button>
          {error && <div className="lg-error">{error}</div>}
        </form>
      </div>
    )
  }

  if (selected) {
    return <SessionView pw={pw} date={selected.date} id={selected.id} onBack={() => (location.hash = '')} />
  }

  return (
    <div className="lg-page">
      <header className="lg-head">
        <h1>Conversation logs</h1>
        <div className="lg-filters">
          <select value={who} onChange={(e) => setWho(e.target.value as typeof who)}>
            <option value="all">Everyone</option>
            <option value="visitors">Visitors only</option>
            <option value="owner">Me only</option>
          </select>
          <label>
            <input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} /> Problems only
          </label>
          <button onClick={() => void load(pw)}>Refresh</button>
        </div>
      </header>
      <p className="lg-muted">
        {visible.length} of {sessions?.length ?? 0} sessions (last 30 days). Problems = a failed action, an error, or a reply slower than 3 s.
      </p>
      <div className="lg-tablewrap">
        <table className="lg-table">
          <thead>
            <tr>
              <th>Started</th>
              <th>Who</th>
              <th>Length</th>
              <th>Turns</th>
              <th>Actions</th>
              <th>Saved</th>
              <th>Reply (avg / max)</th>
              <th>Tokens</th>
              <th>First request</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((s) => (
              <tr key={s.id} onClick={() => (location.hash = `${s.date}/${s.id}`)} className={s.toolErrors || s.errors ? 'lg-bad' : ''}>
                <td>{fmtTime(s.startedAt)}</td>
                <td>
                  {s.owner === true ? <span className="lg-tag lg-me">me</span> : s.owner === false ? <span className="lg-tag lg-visitor">visitor</span> : '–'}
                  <div className="lg-muted lg-small">{[s.region, s.browser].filter(Boolean).join(' · ')}</div>
                </td>
                <td>{fmtDur(s.durationMs)}</td>
                <td>{s.userTurns}</td>
                <td>
                  {s.toolCalls}
                  {s.toolErrors > 0 && <span className="lg-errcount"> · {s.toolErrors} failed</span>}
                </td>
                <td>{s.saves > 0 ? `✓ ${s.saves}` : '–'}</td>
                <td className={(s.maxLatencyMs ?? 0) > 3000 ? 'lg-warn' : ''}>
                  {fmtMs(s.avgLatencyMs)} / {fmtMs(s.maxLatencyMs)}
                </td>
                <td>{s.tokens ? `${Math.round(s.tokens / 1000)}k` : '–'}</td>
                <td className="lg-first">{s.firstUserText ?? <span className="lg-muted">(no speech)</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function fromHash(): { date: string; id: string } | null {
  const m = location.hash.match(/^#(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9-]+)$/)
  return m ? { date: m[1], id: m[2] } : null
}

/** Events that are bookkeeping rather than conversation; hidden unless "all events" is on. */
const NOISE = new Set([
  'response.done', 'tool.roundtrip', 'user.speech_started', 'user.speech_stopped',
  'agent.progress_requested', 'agent.goodbye_requested', 'client.start', 'log',
])

function SessionView({ pw, date, id, onBack }: { pw: string; date: string; id: string; onBack: () => void }) {
  const [data, setData] = useState<{ summary: Summary; events: Ev[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [all, setAll] = useState(false)

  useEffect(() => {
    get<{ summary: Summary; events: Ev[] }>(`/api/logs/sessions/${date}/${id}`, pw).then(setData, (e) => setError((e as Error).message))
  }, [pw, date, id])

  const start = data?.events[0] ? Date.parse(data.events[0].ts) : 0
  const events = (data?.events ?? []).filter((e) => all || !NOISE.has(e.event) || e.level === 'error' || e.level === 'warn')

  return (
    <div className="lg-page lg-session">
      <header className="lg-head">
        <button onClick={onBack}>← All sessions</button>
        <label>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> All events
        </label>
      </header>
      {error && <div className="lg-error">{error}</div>}
      {data && (
        <>
          <div className="lg-summary">
            <div>
              <b>{fmtTime(data.summary.startedAt)}</b> · {fmtDur(data.summary.durationMs)} ·{' '}
              {data.summary.owner === true ? 'me' : data.summary.owner === false ? 'visitor' : 'unknown'}
              {data.summary.region && ` · ${data.summary.region}`}
              {data.summary.browser && ` · ${data.summary.browser}`}
            </div>
            <div className="lg-muted">
              {data.summary.userTurns} turns · {data.summary.toolCalls} actions ({data.summary.toolErrors} failed) · {data.summary.saves} saved ·{' '}
              {data.summary.interruptions} interruptions · reply avg {fmtMs(data.summary.avgLatencyMs)}, max {fmtMs(data.summary.maxLatencyMs)} ·{' '}
              {data.summary.tokens.toLocaleString()} tokens · ended: {data.summary.endReason ?? '–'}
            </div>
            <div className="lg-muted lg-small">Session {id}</div>
          </div>
          <div className="lg-timeline">
            {events.map((e, i) => (
              <Row key={i} e={e} t={Date.parse(e.ts) - start} />
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function Row({ e, t }: { e: Ev; t: number }) {
  const at = <span className="lg-t">{(t / 1000).toFixed(1)}s</span>
  const s = (k: string) => (e[k] == null ? '' : String(e[k]))
  switch (e.event) {
    case 'user.transcript':
      return (
        <div className="lg-row lg-user">
          {at}
          <div className="lg-bubble">{s('text')}</div>
        </div>
      )
    case 'agent.transcript':
      return (
        <div className="lg-row lg-agent">
          {at}
          <div className="lg-bubble">{s('text')}</div>
        </div>
      )
    case 'agent.progress':
    case 'agent.goodbye':
      return (
        <div className="lg-row lg-agent">
          {at}
          <div className="lg-bubble lg-aside">
            {s('text')} <span className="lg-muted">({e.event === 'agent.progress' ? 'progress update' : 'goodbye'})</span>
          </div>
        </div>
      )
    case 'tool.call': {
      const ok = e.ok === true
      const opp = e.opportunity as { name?: string; stage?: string } | undefined
      return (
        <div className={`lg-row lg-tool ${ok ? '' : 'lg-toolbad'}`}>
          {at}
          <div>
            <span className="lg-icon">{ok ? '✓' : '✕'}</span> <b>{s('tool')}</b> <code>{JSON.stringify(e.args ?? {})}</code>{' '}
            <span className="lg-muted">{fmtMs(Number(e.ms))}</span>
            {ok && opp?.name && (
              <span className="lg-muted">
                {' '}
                → {opp.name}
                {opp.stage ? ` (${opp.stage})` : ''}
              </span>
            )}
            {ok && typeof e.count === 'number' && <span className="lg-muted"> → {e.count} matches</span>}
            {!ok && <div className="lg-toolerr">{s('error')}</div>}
          </div>
        </div>
      )
    }
    case 'agent.audio_started':
      return Number(e.latencyMs) > 0 ? (
        <div className={`lg-row lg-meta ${Number(e.latencyMs) > 3000 ? 'lg-warn' : ''}`}>
          {at}
          <div>⏱ agent started speaking {fmtMs(Number(e.latencyMs))} after {s('after') || '–'}</div>
        </div>
      ) : null
    case 'agent.interrupted':
      return (
        <div className="lg-row lg-meta">
          {at}
          <div>⤺ user interrupted the agent</div>
        </div>
      )
    case 'agent.language':
      return (
        <div className="lg-row lg-meta">
          {at}
          <div>
            🌐 language: {s('from')} → {s('to')}
          </div>
        </div>
      )
    case 'session.started':
      return (
        <div className="lg-row lg-meta">
          {at}
          <div>
            ▶ session started ({e.owner === true ? 'me' : e.owner === false ? 'visitor' : 'who: unknown'}
            {e.region ? `, ${s('region')}` : ''}), browser ready in {fmtMs(Number(e.ms))}
          </div>
        </div>
      )
    case 'client.end':
    case 'session.ended':
      return (
        <div className="lg-row lg-meta">
          {at}
          <div>■ {e.event === 'client.end' ? `call ended (${s('reason')})` : 'browser closed'}</div>
        </div>
      )
    default: {
      const { ts: _ts, event, level, source: _s, stream: _st, sessionId: _id, ...rest } = e
      void _ts
      void _s
      void _st
      void _id
      return (
        <div className={`lg-row lg-meta ${level === 'error' ? 'lg-bad' : level === 'warn' ? 'lg-warn' : ''}`}>
          {at}
          <div>
            {event} <code>{JSON.stringify(rest).slice(0, 300)}</code>
          </div>
        </div>
      )
    }
  }
}
