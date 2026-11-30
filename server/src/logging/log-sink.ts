export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * `server`: what the backend did (startup, browser sessions, tool calls, errors).
 * `conversation`: one visitor's voice session, as reported by their browser,
 * plus the server-side tool calls made on their behalf.
 */
export type LogStream = 'server' | 'conversation';

export interface LogEntry {
  /** ISO timestamp. */
  ts: string;
  level: LogLevel;
  stream: LogStream;
  /** Short dotted event name, e.g. "tool.call", "user.transcript". */
  event: string;
  sessionId?: string;
  /** Where the event was observed. */
  source: 'server' | 'client';
  [key: string]: unknown;
}

/**
 * Where log entries go. Transport and storage are kept separate from the code
 * that produces events, so adding a destination (Axiom, Kafka, Elasticsearch)
 * means one new class here and no changes elsewhere.
 */
export interface LogSink {
  write(entry: LogEntry): void;
  /** Flush and release resources on shutdown. */
  close?(): Promise<void>;
}
