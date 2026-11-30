import { api, type ToolResult } from './api'

export type AgentStatus = 'idle' | 'connecting' | 'listening' | 'user-speaking' | 'thinking' | 'speaking' | 'acting'

export type LogEntry =
  | { kind: 'user' | 'agent'; text: string; id: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown>; result?: ToolResult; id: string }
  | { kind: 'system'; text: string; id: string }

interface Callbacks {
  onStatus: (s: AgentStatus) => void
  onLog: (entry: LogEntry) => void
  onLogUpdate: (id: string, patch: Partial<LogEntry>) => void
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

  constructor(sessionId: string, cb: Callbacks) {
    this.sessionId = sessionId
    this.cb = cb
    this.audioEl.autoplay = true
  }

  async connect() {
    this.cb.onStatus('connecting')
    const { clientSecret, model } = await api.realtimeToken()

    this.pc = new RTCPeerConnection()
    this.pc.ontrack = (e) => (this.audioEl.srcObject = e.streams[0])
    this.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    this.mic.getTracks().forEach((t) => this.pc!.addTrack(t, this.mic!))

    this.dc = this.pc.createDataChannel('oai-events')
    this.dc.onmessage = (e) => void this.onEvent(JSON.parse(e.data))
    this.dc.onopen = () => {
      // Let the agent greet first.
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
  }

  setMuted(muted: boolean) {
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = !muted))
  }

  close() {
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
        this.cb.onStatus('user-speaking')
        break
      case 'input_audio_buffer.speech_stopped':
        this.cb.onStatus('thinking')
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (ev.transcript?.trim()) this.cb.onLog({ kind: 'user', text: ev.transcript.trim(), id: ev.item_id })
        break
      case 'response.created':
        this.responseActive = true
        break
      case 'output_audio_buffer.started':
        this.cb.onStatus('speaking')
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (!this.responseActive) this.cb.onStatus('listening')
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (ev.transcript?.trim()) this.cb.onLog({ kind: 'agent', text: ev.transcript.trim(), id: ev.item_id })
        break
      case 'response.done':
        this.responseActive = false
        await this.handleResponseDone(ev.response)
        break
      case 'error':
        // "no active response" after a barge-in cancel is expected noise.
        if (!/active response/i.test(ev.error?.message ?? '')) {
          this.cb.onLog({ kind: 'system', text: `Realtime error: ${ev.error?.message}`, id: crypto.randomUUID() })
        }
        break
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async handleResponseDone(response: any) {
    const calls: FunctionCallItem[] = (response?.output ?? []).filter(
      (i: FunctionCallItem) => i.type === 'function_call' && i.status !== 'incomplete',
    )

    if (calls.length === 0) {
      if (this.pendingResponse) this.requestResponse()
      else this.cb.onStatus('listening')
      return
    }

    // Run calls in order; the browser can only do one thing at a time anyway.
    this.cb.onStatus('acting')
    for (const call of calls) {
      if (this.closed) return
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(call.arguments || '{}')
      } catch {
        /* model sent malformed JSON; tool will reject */
      }
      const logId = call.call_id
      this.cb.onLog({ kind: 'tool', name: call.name, args, id: logId })
      let result: ToolResult
      try {
        result = await api.runTool(this.sessionId, call.name, args)
      } catch (e) {
        result = { ok: false, error: (e as Error).message }
      }
      this.cb.onLogUpdate(logId, { result } as Partial<LogEntry>)
      this.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) },
      })
    }
    this.requestResponse()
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
    this.send({ type: 'response.create' })
    this.cb.onStatus('thinking')
  }
}
