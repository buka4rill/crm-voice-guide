import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { LogEntry, LogLevel, LogSink, LogStream } from './log-sink';

/** Longest string value kept in a log entry; longer ones are truncated. */
const MAX_STRING = 4_000;
/**
 * Keys whose values are never written to logs. "token" alone would also hide
 * usage counts like `total_tokens`, so only credential-style names match.
 */
const SECRET_KEYS =
  /secret|api[-_]?key|authorization|password|cookie|^token$|(access|refresh|auth|id|session|bearer)[-_]?token$/i;

/**
 * The single entry point for structured logs. Fans each entry out to every
 * configured sink; a failing sink never affects the request being served.
 */
@Injectable()
export class LoggingService implements OnModuleDestroy {
  private sinks: LogSink[] = [];

  setSinks(sinks: LogSink[]) {
    this.sinks = sinks;
  }

  server(level: LogLevel, event: string, data: Record<string, unknown> = {}) {
    this.emit('server', level, event, 'server', data);
  }

  /**
   * Logs to the visitor's conversation file. Server-side events (tool calls)
   * are also written to the server log so failures show up in one place.
   */
  conversation(
    sessionId: string,
    level: LogLevel,
    event: string,
    data: Record<string, unknown> = {},
    source: 'server' | 'client' = 'server',
  ) {
    this.emit('conversation', level, event, source, { ...data, sessionId });
    if (source === 'server')
      this.emit('server', level, event, source, { ...data, sessionId });
  }

  private emit(
    stream: LogStream,
    level: LogLevel,
    event: string,
    source: 'server' | 'client',
    data: Record<string, unknown>,
  ) {
    const entry: LogEntry = {
      ts: typeof data.ts === 'string' ? data.ts : new Date().toISOString(),
      level,
      stream,
      event,
      source,
      ...(sanitize(data) as Record<string, unknown>),
    };
    for (const sink of this.sinks) {
      try {
        sink.write(entry);
      } catch {
        /* never let logging break the app */
      }
    }
  }

  async onModuleDestroy() {
    await Promise.all(
      this.sinks.map((s) => s.close?.().catch(() => undefined)),
    );
  }
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth limit]';
  if (typeof value === 'string') {
    return value.length > MAX_STRING
      ? value.slice(0, MAX_STRING) + '…[truncated]'
      : value;
  }
  if (Array.isArray(value))
    return value.slice(0, 100).map((v) => sanitize(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.test(k) ? '[redacted]' : sanitize(v, depth + 1);
    }
    return out;
  }
  return value;
}
