import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { VoiceAgent, type AgentStatus, type LogEntry } from './voiceAgent'
import { readOwnerFlag } from './owner'

// Read once on page load (also strips ?me=1 / ?me=0 from the address bar).
const IS_OWNER = readOwnerFlag()

/** Longest a single voice session may run on the public demo. */
const SESSION_LIMIT_MIN = 12

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: 'Not started',
  connecting: 'Connecting…',
  listening: 'Listening',
  'user-speaking': 'Hearing you',
  thinking: 'Thinking',
  speaking: 'Speaking',
  acting: 'Working in the CRM',
}

const TOOL_LABEL: Record<string, string> = {
  open_opportunities: 'Open Opportunities board',
  search_opportunities: 'Search opportunities',
  open_opportunity: 'Open opportunity',
  set_stage: 'Select stage',
  save_record: 'Save record',
  cancel_edit: 'Cancel edit',
  read_screen: 'Read the screen',
}

export default function App() {
  const [status, setStatus] = useState<AgentStatus>('idle')
  const [log, setLog] = useState<LogEntry[]>([])
  const [liveViewUrl, setLiveViewUrl] = useState<string | null>(null)
  const [muted, setMuted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agentRef = useRef<VoiceAgent | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  const limitTimerRef = useRef<number | undefined>(undefined)
  const logEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // Block body: newer browsers return a Promise from scrollIntoView, and
    // React treats any returned value as a cleanup function.
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [log])

  useEffect(() => {
    const onUnload = () => {
      // Flushes the conversation log with sendBeacon before the tab goes away.
      agentRef.current?.close('page_closed')
      if (sessionIdRef.current) api.endSession(sessionIdRef.current)
    }
    window.addEventListener('pagehide', onUnload)
    return () => window.removeEventListener('pagehide', onUnload)
  }, [])

  async function start() {
    setError(null)
    setLog([])
    setStatus('connecting')
    try {
      const s = await api.startSession(IS_OWNER)
      sessionIdRef.current = s.sessionId
      setLiveViewUrl(s.liveViewUrl)
      const agent = new VoiceAgent(s.sessionId, {
        onStatus: setStatus,
        onLog: (e) => setLog((l) => [...l, e]),
        onLogUpdate: (id, patch) =>
          setLog((l) => l.map((e) => (e.id === id ? ({ ...e, ...patch } as LogEntry) : e))),
        onEnded: () => stop('agent_ended'),
        onSessionLost: () => {
          stop('session_lost')
          setError('The demo was restarted, so this session ended. Click Start talking to begin again.')
        },
      })
      agentRef.current = agent
      await agent.connect()
      // Public demo: cap the session length (the server closes the browser at 15 min).
      limitTimerRef.current = window.setTimeout(() => {
        stop('time_limit')
        setError(`Demo sessions are limited to ${SESSION_LIMIT_MIN} minutes. Click Start talking to begin a new one.`)
      }, SESSION_LIMIT_MIN * 60_000)
    } catch (e) {
      setError((e as Error).message)
      stop('error')
    }
  }

  function stop(reason: 'user_ended' | 'agent_ended' | 'error' | 'time_limit' | 'session_lost' = 'user_ended') {
    window.clearTimeout(limitTimerRef.current)
    agentRef.current?.close(reason)
    agentRef.current = null
    // Read from the ref: state may not have updated yet if start() just failed.
    if (sessionIdRef.current) api.endSession(sessionIdRef.current)
    sessionIdRef.current = null
    setLiveViewUrl(null)
    setStatus('idle')
    setMuted(false)
  }

  function toggleMute() {
    agentRef.current?.setMuted(!muted)
    setMuted(!muted)
  }

  const running = status !== 'idle'

  return (
    <div className="app">
      <aside className="panel">
        <header>
          <h1>CRM voice guide</h1>
          <p className="sub">
            Ask me to move a deal to another pipeline stage in EspoCRM. Interrupt or correct me any time.
          </p>
        </header>

        <div className="controls">
          {!running ? (
            <button className="primary" onClick={start}>
              Start talking
            </button>
          ) : (
            <>
              <button className="danger" onClick={() => stop()}>
                End session
              </button>
              <button onClick={toggleMute} disabled={status === 'connecting'}>
                {muted ? 'Unmute mic' : 'Mute mic'}
              </button>
            </>
          )}
        </div>

        <div className={`status status-${status}`}>
          <span className="dot" />
          {STATUS_LABEL[status]}
        </div>

        {error && <div className="error">{error}</div>}

        {!running && (
          <div className="hints">
            <p>Try saying:</p>
            <ul>
              <li>“Move the 15 Tablets Purchase deal to Proposal.”</li>
              <li>“Actually, make it Negotiation.”</li>
              <li>“Wait, what does Qualification mean?”</li>
            </ul>
            <p className="privacy">
              Conversations are logged as text (no audio), with the visitor's approximate region and
              browser, to improve this demo.
              {IS_OWNER && <> This browser is marked as the owner's.</>}
            </p>
          </div>
        )}

        <div className="log">
          {log.map((e) => (
            <LogLine key={e.id} entry={e} />
          ))}
          <div ref={logEndRef} />
        </div>
      </aside>

      <main className="stage">
        {liveViewUrl ? (
          <iframe
            src={liveViewUrl}
            title="CRM live view"
            sandbox="allow-same-origin allow-scripts"
            allow="clipboard-read; clipboard-write"
          />
        ) : (
          <div className="placeholder">
            {running
              ? 'Running with a local browser window. Watch the Chrome window the server opened.'
              : 'The CRM will appear here when you start.'}
          </div>
        )}
      </main>
    </div>
  )
}

function LogLine({ entry }: { entry: LogEntry }) {
  if (entry.kind === 'tool') {
    const state = !entry.result ? 'pending' : entry.result.ok ? 'ok' : 'fail'
    const detail =
      (entry.args.stage as string) ?? (entry.args.query as string) ?? ''
    return (
      <div className={`line tool tool-${state}`}>
        <span className="icon">{state === 'pending' ? '…' : state === 'ok' ? '✓' : '✕'}</span>
        {TOOL_LABEL[entry.name] ?? entry.name}
        {detail && <em> · {detail}</em>}
        {entry.result && !entry.result.ok && <div className="tool-error">{entry.result.error}</div>}
      </div>
    )
  }
  return (
    <div className={`line ${entry.kind}`}>
      {entry.kind !== 'system' && <span className="who">{entry.kind === 'user' ? 'You' : 'Guide'}</span>}
      {entry.text}
    </div>
  )
}
