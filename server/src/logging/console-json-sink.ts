import { LogEntry, LogSink } from './log-sink';

/**
 * Prints each entry as one JSON line on stdout. Enabled in production
 * (LOG_FORMAT=json) so hosting platforms like Fly.io can collect and search
 * them; in development Nest's readable console output is used instead.
 */
export class ConsoleJsonSink implements LogSink {
  write(entry: LogEntry): void {
    process.stdout.write(JSON.stringify(entry) + '\n');
  }
}
