import { LogEntry, LogSink } from './log-sink';

const COLORS: Record<string, string> = {
  info: '\x1b[32m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  debug: '\x1b[90m',
};

/**
 * Development console output for structured events (tool calls, session
 * lifecycle). Plain Nest log lines are already printed by Nest itself.
 */
export class PrettyConsoleSink implements LogSink {
  write(e: LogEntry): void {
    if (e.stream !== 'server' || e.event === 'log') return;
    const {
      ts,
      level,
      event,
      sessionId,
      stream: _s,
      source: _src,
      ...rest
    } = e;
    void _s;
    void _src;
    const time = ts.slice(11, 19);
    const sid = sessionId ? ` ${String(sessionId).slice(0, 8)}` : '';
    const color = COLORS[level] ?? '';
    process.stdout.write(
      `${color}${time} ${level.toUpperCase().padEnd(5)}\x1b[0m [${event}]${sid} ${JSON.stringify(rest)}\n`,
    );
  }
}
