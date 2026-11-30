import {
  createWriteStream,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  WriteStream,
} from 'fs';
import { join } from 'path';
import { LogEntry, LogSink } from './log-sink';

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Appends JSON Lines files:
 *   <dir>/server/2026-11-30.jsonl
 *   <dir>/conversations/2026-11-30/<sessionId>.jsonl
 * Files older than `retentionDays` are deleted on startup.
 */
export class FileSink implements LogSink {
  private readonly streams = new Map<string, WriteStream>();

  constructor(
    private readonly dir: string,
    retentionDays: number,
  ) {
    mkdirSync(join(dir, 'server'), { recursive: true });
    mkdirSync(join(dir, 'conversations'), { recursive: true });
    this.prune(retentionDays);
  }

  write(entry: LogEntry): void {
    const day = entry.ts.slice(0, 10);
    let file: string;
    if (
      entry.stream === 'conversation' &&
      entry.sessionId &&
      SESSION_ID.test(entry.sessionId)
    ) {
      file = join(this.dir, 'conversations', day, `${entry.sessionId}.jsonl`);
    } else {
      file = join(this.dir, 'server', `${day}.jsonl`);
    }
    this.stream(file).write(JSON.stringify(entry) + '\n');
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.streams.values()].map((s) => new Promise<void>((r) => s.end(r))),
    );
    this.streams.clear();
  }

  private stream(file: string): WriteStream {
    let s = this.streams.get(file);
    if (!s) {
      mkdirSync(join(file, '..'), { recursive: true });
      s = createWriteStream(file, { flags: 'a' });
      s.on('error', () => this.streams.delete(file));
      this.streams.set(file, s);
      // Keep only recently used files open; conversations are short-lived.
      if (this.streams.size > 50) {
        const [oldest] = this.streams.keys();
        this.streams.get(oldest)?.end();
        this.streams.delete(oldest);
      }
    }
    return s;
  }

  private prune(retentionDays: number) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const sweep = (dir: string) => {
      for (const name of safeReaddir(dir)) {
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) {
          sweep(path);
          if (safeReaddir(path).length === 0) rmSync(path, { recursive: true });
        } else if (stat.mtimeMs < cutoff) {
          rmSync(path);
        }
      }
    };
    sweep(join(this.dir, 'server'));
    sweep(join(this.dir, 'conversations'));
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
