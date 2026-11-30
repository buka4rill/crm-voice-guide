# CRM Voice Guide

A voice agent that guides you through moving an opportunity to another pipeline stage in the [EspoCRM public demo](https://demo.us.espocrm.com/), operating the real UI in a browser while it talks.

## How it works

```
 Browser (Vite + React)                     NestJS server                    Cloud browser
 ┌────────────────────────┐   tool calls   ┌──────────────────────┐  CDP   ┌──────────────┐
 │ mic ⇄ WebRTC ⇄ OpenAI  │ ─────────────▶ │ ToolRunner (queued)  │ ─────▶ │ EspoCRM demo │
 │ Realtime (voice+tools) │ ◀───────────── │ EspoService (UI ops, │        │ (Playwright) │
 │ live view <iframe> ◀───┼────────────────┼── verified on DOM)   │        └──────────────┘
 └────────────────────────┘                └──────────────────────┘
```

- **Voice:** OpenAI Realtime over WebRTC, straight from the browser. The server only mints a short-lived client secret, so the API key never reaches the client. Semantic VAD with `interrupt_response` means speaking over the agent stops it immediately.
- **Actions:** the model calls narrow tools (`search_opportunities`, `open_opportunity`, `set_stage`, `save_record`, `cancel_edit`, `read_screen`). Each one drives the visible UI with Playwright, highlights the element first so viewers can follow, and **verifies the result on screen** before returning. Failures come back as `ok:false` with a reason the agent reads out, never as a silent success.
- **Saving is gated:** `set_stage` selects a value without saving; the agent must get a spoken "yes" before `save_record`. That leaves a window for corrections ("actually, Negotiation").
- **Isolation:** every visitor gets their own browser session; tool calls are serialized per session; idle sessions close after 10 minutes.

## Run locally

```bash
npm run install:all
cp .env.example .env        # add OPENAI_API_KEY (Browserbase optional locally)
npm run dev:server          # http://localhost:3000
npm run dev:web             # http://localhost:5173
```

Without `BROWSERBASE_API_KEY` the server opens a local Chrome window instead of an embedded live view.

## Logging

Structured [JSON Lines](https://jsonlines.org/) logs are written to `logs/` (git-ignored), whichever directory the server is started from:

```
logs/server/2026-11-30.jsonl                       # startup, browser sessions, tool calls, errors
logs/conversations/2026-11-30/<sessionId>.jsonl    # one voice session end to end
```

The voice conversation runs browser ↔ OpenAI and never passes through the server, so the browser reports it: transcripts (text only, no audio), barge-ins, response status and token usage, realtime errors, and **latency from the user finishing to hearing the agent**. It batches events to `POST /api/sessions/:id/events`. Server-side tool calls (args, result, duration) go to the same conversation file, so one file is a full timeline:

```bash
# every failed tool call today
grep '"ok":false' logs/server/$(date +%F).jsonl
# a session's timeline: who said what, which tools ran, how long things took
cat logs/conversations/2026-11-30/<sessionId>.jsonl | jq -c '{ts, event, text, tool, ms, latencyMs}'
```

Destinations are pluggable through `LogSink` (`server/src/logging/log-sink.ts`): `FileSink` and a console sink today. Shipping to Axiom, Elasticsearch/Kibana or Kafka is one more `LogSink` class, with no change to the code that emits events. Values under keys that look like secrets or tokens are redacted, and files older than `LOG_RETENTION_DAYS` (default 14) are deleted on startup.

## Deploy

`Dockerfile` builds both apps; Nest serves the built frontend and `/api`. Set `OPENAI_API_KEY`, `BROWSERBASE_API_KEY` (and `BROWSERBASE_PROJECT_ID` if your key needs it) on Railway / Render / Fly.io.

## Known limitations

- The EspoCRM demo is shared and public: other people can rename or move the same deals, so the agent re-reads the record instead of trusting earlier results.
- Only the stage field is edited; other fields (probability, close date) are left to Espo's defaults.
- Selectors target EspoCRM's current UI; a major Espo UI update could break them.
