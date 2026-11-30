import { api, type ToolResult } from './api'
import { ConversationLog } from './conversationLog'

export type AgentStatus = 'idle' | 'connecting' | 'listening' | 'user-speaking' | 'thinking' | 'speaking' | 'acting'

export type LogEntry =
  | { kind: 'user' | 'agent'; text: string; id: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown>; result?: ToolResult; id: string }
  | { kind: 'system'; text: string; id: string }

interface Callbacks {
  onStatus: (s: AgentStatus) => void
  onLog: (entry: LogEntry) => void
  onLogUpdate: (id: string, patch: Partial<LogEntry>) => void
  /** The agent hung up (end_session tool), after finishing its goodbye. */
  onEnded: () => void
  /** The server no longer has this visitor's CRM browser (it restarted). */
  onSessionLost: () => void
}

/** Server error when the visitor's browser session no longer exists. */
const SESSION_GONE = /session not found or expired/i

/** What the agent is doing during each tool, for spoken progress updates. */
const PROGRESS_PHRASES: Record<string, string> = {
  open_opportunities: 'opening the Opportunities board',
  search_opportunities: 'searching for the deal',
  open_opportunity: 'opening the deal',
  set_stage: 'changing the stage',
  save_record: 'saving the change',
  cancel_edit: 'discarding the unsaved edit',
  read_screen: 'checking the screen',
}

/** set_language values -> ISO-639-1 codes for the transcription hint. */
const LANGUAGE_CODES: Record<string, string> = {
  English: 'en', German: 'de', French: 'fr', Spanish: 'es', Italian: 'it',
  Portuguese: 'pt', Dutch: 'nl', Polish: 'pl', Swedish: 'sv',
}

interface FunctionCallItem {
  type: 'function_call'
  status?: string
  call_id: string
  name: string
  arguments: string
}

/**
 * Browser side of the OpenAI Realtime call. Audio flows over WebRTC straight
 * to OpenAI; tool calls arrive on the data channel and are forwarded to the
 * Nest server, which drives the CRM browser.
 */
export class VoiceAgent {
  private pc?: RTCPeerConnection
  private dc?: RTCDataChannel
  private mic?: MediaStream
  private audioEl = new Audio()
  private responseActive = false
  private pendingResponse = false
  private closed = false
  private sessionId: string
  private cb: Callbacks
  private log: ConversationLog
  /** When the user last stopped speaking, or a tool result was sent back. */
  private waitingSince: number | null = null
  private waitingFor: 'user' | 'tool' | 'greeting' | null = null

  constructor(sessionId: string, cb: Callbacks) {
    this.sessionId = sessionId
    this.cb = cb
    this.audioEl.autoplay = true
    this.log = new ConversationLog(sessionId)
  }

  async connect() {
    this.cb.onStatus('connecting')
    const started = performance.now()
    this.log.info('client.start', { userAgent: navigator.userAgent })
    try {
      const { clientSecret, model, transcription } = await api.realtimeToken(this.sessionId)
      this.transcription = transcription

      this.pc = new RTCPeerConnection()
      this.pc.ontrack = (e) => (this.audioEl.srcObject = e.streams[0])
      this.pc.onconnectionstatechange = () => {
        const state = this.pc?.connectionState
        if (state === 'failed' || state === 'disconnected') this.log.warn('realtime.connection_state', { state })
      }
      try {
        this.mic = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
      } catch (e) {
        this.log.error('mic.unavailable', { error: (e as Error).message })
        throw new Error('Microphone access is needed to talk to the guide.')
      }
      this.mic.getTracks().forEach((t) => this.pc!.addTrack(t, this.mic!))

      this.dc = this.pc.createDataChannel('oai-events')
      this.dc.onmessage = (e) => void this.onEvent(JSON.parse(e.data))
      this.dc.onopen = () => {
        this.log.info('realtime.connected', { model, ms: Math.round(performance.now() - started) })
        // Let the agent greet first.
        this.markWaiting('greeting')
        this.send({ type: 'response.create' })
        this.cb.onStatus('thinking')
      }

      const offer = await this.pc.createOffer()
      await this.pc.setLocalDescription(offer)
      const res = await fetch(`https://api.openai.com/v1/realtime/calls?model=${encodeURIComponent(model)}`, {
        method: 'POST',
        body: offer.sdp,
        headers: { Authorization: `Bearer ${clientSecret}`, 'Content-Type': 'application/sdp' },
      })
      if (!res.ok) throw new Error(`Realtime connection failed: ${await res.text()}`)
      await this.pc.setRemoteDescription({ type: 'answer', sdp: await res.text() })
    } catch (e) {
      this.log.error('client.connect_failed', { error: (e as Error).message })
      throw e
    }
  }

  private endRequested = false
  private endTimer?: number
  private toolsRunning = 0
  /** Language the agent is speaking, reported by the set_language tool. */
  private language = 'English'
  /** Transcription settings from the server, re-sent with a language hint. */
  private transcription: Record<string, unknown> = {}

  /**
   * Tells speech-to-text which language to expect, so the on-screen and logged
   * transcripts stop drifting into other languages ("Ja" came out as Korean).
   */
  private hintTranscriptionLanguage(language: string) {
    const code = LANGUAGE_CODES[language]
    if (!code || !this.transcription.model) return
    this.send({
      type: 'session.update',
      session: { type: 'realtime', audio: { input: { transcription: { ...this.transcription, language: code } } } },
    })
  }
  /** event_id of a progress request that hasn't started a response yet. */
  private progressPending: string | null = null

  private abandonProgress(eventId: string, reason: string) {
    if (this.progressPending !== eventId) return
    this.progressPending = null
    this.responseActive = false
    this.log.warn('agent.progress_failed', { reason })
    if (this.pendingResponse) this.requestResponse()
  }
  /** Out-of-band response id -> purpose ("progress" | "goodbye"), to label transcripts. */
  private outOfBandPurpose = new Map<string, string>()

  private finishEnd() {
    if (this.closed) return
    window.clearTimeout(this.endTimer)
    this.cb.onEnded()
  }

  private markWaiting(kind: 'user' | 'tool' | 'greeting') {
    this.waitingSince = performance.now()
    this.waitingFor = kind
  }

  setMuted(muted: boolean) {
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = !muted))
  }

  close(reason = 'user_ended') {
    if (!this.closed) {
      this.log.info('client.end', { reason })
      this.log.close()
    }
    this.closed = true
    this.dc?.close()
    this.pc?.close()
    this.mic?.getTracks().forEach((t) => t.stop())
    this.audioEl.srcObject = null
    this.cb.onStatus('idle')
  }

  private send(event: Record<string, unknown>) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(event))
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onEvent(ev: any) {
    switch (ev.type) {
      case 'input_audio_buffer.speech_started':
        // Speaking while the agent talks is a barge-in.
        this.log.info('user.speech_started', { whileAgentResponding: this.responseActive })
        this.cb.onStatus('user-speaking')
        break
      case 'input_audio_buffer.speech_stopped':
        this.log.info('user.speech_stopped')
        this.markWaiting('user')
        this.cb.onStatus('thinking')
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (ev.transcript?.trim()) {
          this.log.info('user.transcript', { text: ev.transcript.trim(), itemId: ev.item_id })
          this.cb.onLog({ kind: 'user', text: ev.transcript.trim(), id: ev.item_id })
        }
        break
      case 'response.created':
        this.responseActive = true
        if (ev.response?.metadata?.purpose) {
          this.progressPending = null
          this.outOfBandPurpose.set(ev.response.id, ev.response.metadata.purpose)
        }
        break
      case 'output_audio_buffer.started':
        // Time from the user finishing (or a tool result) to hearing the agent.
        if (this.waitingSince !== null) {
          this.log.info('agent.audio_started', {
            after: this.waitingFor,
            latencyMs: Math.round(performance.now() - this.waitingSince),
          })
          this.waitingSince = null
        }
        this.cb.onStatus('speaking')
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (this.endRequested) {
          this.finishEnd()
          break
        }
        if (!this.responseActive) this.cb.onStatus(this.toolsRunning > 0 ? 'acting' : 'listening')
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (ev.transcript?.trim()) {
          const purpose = this.outOfBandPurpose.get(ev.response_id)
          this.log.info(purpose ? `agent.${purpose}` : 'agent.transcript', {
            text: ev.transcript.trim(),
            itemId: ev.item_id,
          })
          this.cb.onLog({ kind: 'agent', text: ev.transcript.trim(), id: ev.item_id })
        }
        break
      case 'response.done': {
        this.responseActive = false
        const r = ev.response ?? {}
        const toolCalls = (r.output ?? []).filter((i: { type: string }) => i.type === 'function_call').length
        if (r.status === 'cancelled') {
          this.log.info('agent.interrupted', { reason: r.status_details?.reason, responseId: r.id })
        }
        this.log.info('response.done', {
          responseId: r.id,
          purpose: r.metadata?.purpose ?? 'turn',
          status: r.status,
          toolCalls,
          // Token usage per response, useful for tracking cost.
          usage: r.usage,
        })
        await this.handleResponseDone(r)
        break
      }
      case 'error':
        if (this.progressPending && ev.error?.event_id === this.progressPending) {
          this.log.warn('realtime.error', { error: ev.error, during: 'progress' })
          this.abandonProgress(this.progressPending, 'rejected')
          break
        }
        // "no active response" after a barge-in cancel is expected noise.
        if (!/active response/i.test(ev.error?.message ?? '')) {
          this.log.error('realtime.error', { error: ev.error })
          this.cb.onLog({ kind: 'system', text: `Realtime error: ${ev.error?.message}`, id: crypto.randomUUID() })
        }
        break
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handleResponseDone(response: any) {
    const allCalls: FunctionCallItem[] = (response?.output ?? []).filter(
      (i: FunctionCallItem) => i.type === 'function_call' && i.status !== 'incomplete',
    )

    const spoke = (response?.output ?? []).some((i: { type: string }) => i.type === 'message')

    // end_session is handled here, not on the server: let the goodbye finish
    // playing, then hang up. If the model skipped the goodbye, ask for one.
    if (allCalls.some((c) => c.name === 'end_session')) {
      this.log.info('agent.end_session', { spokeGoodbye: spoke })
      this.endRequested = true
      this.cb.onStatus('speaking')
      if (!spoke) {
        this.speakOutOfBand(
          'goodbye',
          `Say ONLY a short, friendly one-sentence goodbye to the user. Speak ${this.language}.`,
        )
      }
      // If no audio plays (or the stop event never arrives), end anyway.
      this.endTimer = window.setTimeout(() => this.finishEnd(), spoke ? 4000 : 7000)
      return
    }
    const calls = allCalls

    if (calls.length === 0) {
      if (this.pendingResponse) this.requestResponse()
      else if (this.toolsRunning > 0) this.cb.onStatus('acting')
      else this.cb.onStatus('listening')
      return
    }

    // The model sometimes chains a second action without saying anything,
    // leaving several seconds of silence. If this response had no speech,
    // ask for a short spoken progress update while the action runs.
    const doing = PROGRESS_PHRASES[calls[0].name]
    if (!spoke && doing) {
      this.speakOutOfBand(
        'progress',
        `Say ONLY a very short progress update (at most 6 words) telling the user you're ${doing}. ` +
          `Speak ${this.language}. No questions, no other words.`,
        calls[0].name,
      )
    }

    // Run calls in order; the browser can only do one thing at a time anyway.
    this.cb.onStatus('acting')
    this.toolsRunning++
    try {
      await this.runCalls(calls)
    } finally {
      this.toolsRunning--
    }
    this.requestResponse()
  }

  private async runCalls(calls: FunctionCallItem[]) {
    for (const call of calls) {
      if (this.closed) return
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(call.arguments || '{}')
      } catch {
        /* model sent malformed JSON; tool will reject */
      }
      const logId = call.call_id
      const started = performance.now()
      let result: ToolResult
      if (call.name === 'set_language') {
        // Client-only: remember the language for out-of-band updates.
        const language = String(args.language ?? '')
        if (language) {
          this.log.info('agent.language', { from: this.language, to: language })
          this.language = language
          this.hintTranscriptionLanguage(language)
        }
        result = { ok: true, language: this.language }
      } else {
        this.cb.onLog({ kind: 'tool', name: call.name, args, id: logId })
        try {
          result = await api.runTool(this.sessionId, call.name, args)
        } catch (e) {
          result = { ok: false, error: (e as Error).message }
        }
        // The server restarted (e.g. a deploy) and this visitor's CRM browser
        // is gone. Nothing the agent says can fix that, so end the session
        // cleanly and tell the user how to start again.
        if (!result.ok && SESSION_GONE.test(result.error ?? '')) {
          this.log.warn('session.lost', { tool: call.name })
          this.cb.onLogUpdate(logId, { result } as Partial<LogEntry>)
          this.cb.onSessionLost()
          return
        }
      }
      // Round-trip as the user experiences it (server also logs its own timing).
      this.log[result.ok ? 'info' : 'warn']('tool.roundtrip', {
        tool: call.name,
        callId: call.call_id,
        ok: result.ok,
        ms: Math.round(performance.now() - started),
        ...(result.ok ? {} : { error: result.error }),
      })
      this.cb.onLogUpdate(logId, { result } as Partial<LogEntry>)
      this.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) },
      })
    }
  }

  /**
   * Out-of-band response: spoken audio that is NOT added to the conversation,
   * so it can't confuse the model's own turn-taking. Marked active right away
   * so a tool finishing first queues its follow-up instead of colliding.
   */
  private speakOutOfBand(purpose: 'progress' | 'goodbye', instructions: string, tool?: string) {
    if (this.closed) return
    this.responseActive = true
    this.log.info(`agent.${purpose}_requested`, { tool, language: this.language })
    const eventId = `${purpose}_${Date.now()}`
    this.progressPending = eventId
    // If the response never starts (rejected, dropped), don't block the agent.
    window.setTimeout(() => this.abandonProgress(eventId, 'timeout'), 3000)
    this.send({
      event_id: eventId,
      type: 'response.create',
      response: {
        // Out-of-band responses don't see the conversation, which is why the
        // language is passed explicitly (set via the set_language tool).
        conversation: 'none',
        // No conversation context: the instruction says everything needed
        // (including the language), and sending the whole history made each
        // few-word update cost ~2,000 input tokens.
        input: [],
        metadata: { purpose },
        output_modalities: ['audio'],
        tool_choice: 'none',
        instructions,
      },
    })
  }

  /**
   * Ask the model to continue. If the user started a new turn while a tool was
   * running, a response may already be in flight; queue instead of colliding.
   */
  private requestResponse() {
    if (this.responseActive) {
      this.pendingResponse = true
      return
    }
    this.pendingResponse = false
    if (this.waitingSince === null) this.markWaiting('tool')
    this.send({ type: 'response.create' })
    this.cb.onStatus('thinking')
  }
}
