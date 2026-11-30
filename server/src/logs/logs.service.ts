import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'fs';
import { join } from 'path';
import { DEFAULT_LOG_DIR } from '../logging/logging.module';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SESSION = /^[A-Za-z0-9-]{1,64}$/;

/** One row in the session list. */
export interface SessionSummary {
  date: string;
  id: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  owner: boolean | null;
  region: string | null;
  browser: string | null;
  userTurns: number;
  toolCalls: number;
  toolErrors: number;
  saves: number;
  interruptions: number;
  errors: number;
  tokens: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  endReason: string | null;
  firstUserText: string | null;
}

type LogEvent = Record<string, unknown> & {
  ts: string;
  event: string;
  level?: string;
};

/**
 * Read-only access to the conversation log files written by FileSink
 * (<dir>/conversations/<date>/<sessionId>.jsonl). Summaries are cached by
 * file modification time, so listing stays cheap as files accumulate.
 */
@Injectable()
export class LogsService {
  private readonly dir: string;
  private readonly cache = new Map<
    string,
    { mtimeMs: number; summary: SessionSummary }
  >();

  constructor(config: ConfigService) {
    this.dir = join(
      config.get<string>('LOG_DIR') ?? DEFAULT_LOG_DIR,
      'conversations',
    );
  }

  async listSessions(days = 14): Promise<SessionSummary[]> {
    const dates = (await readdirSafe(this.dir))
      .filter((d) => DATE.test(d))
      .sort()
      .reverse()
      .slice(0, days);
    const out: SessionSummary[] = [];
    for (const date of dates) {
      for (const file of await readdirSafe(join(this.dir, date))) {
        if (!file.endsWith('.jsonl')) continue;
        const id = file.slice(0, -'.jsonl'.length);
        if (!SESSION.test(id)) continue;
        const summary = await this.summarize(date, id).catch(() => null);
        if (summary) out.push(summary);
      }
    }
    return out.sort((a, b) =>
      (b.startedAt ?? '').localeCompare(a.startedAt ?? ''),
    );
  }

  async getSession(
    date: string,
    id: string,
  ): Promise<{ summary: SessionSummary; events: LogEvent[] }> {
    if (!DATE.test(date) || !SESSION.test(id)) throw new NotFoundException();
    const events = await this.read(date, id).catch(() => {
      throw new NotFoundException('Session not found');
    });
    return { summary: summarize(date, id, events), events };
  }

  private async summarize(date: string, id: string): Promise<SessionSummary> {
    const path = this.path(date, id);
    const { mtimeMs } = await fs.stat(path);
    const key = `${date}/${id}`;
    const hit = this.cache.get(key);
    if (hit && hit.mtimeMs === mtimeMs) return hit.summary;
    const summary = summarize(date, id, await this.read(date, id));
    this.cache.set(key, { mtimeMs, summary });
    return summary;
  }

  private async read(date: string, id: string): Promise<LogEvent[]> {
    const text = await fs.readFile(this.path(date, id), 'utf8');
    const events: LogEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as LogEvent);
      } catch {
        /* skip a partially written line */
      }
    }
    return events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  }

  private path(date: string, id: string) {
    return join(this.dir, date, `${id}.jsonl`);
  }
}

function summarize(
  date: string,
  id: string,
  events: LogEvent[],
): SessionSummary {
  const of = (name: string) => events.filter((e) => e.event === name);
  const started = of('session.started')[0];
  const ended = of('client.end')[0] ?? of('session.ended')[0];
  const latencies = of('agent.audio_started')
    .filter((e) => e.after === 'user')
    .map((e) => Number(e.latencyMs))
    .filter((n) => Number.isFinite(n));
  const tools = of('tool.call');
  const first = events[0]?.ts ?? null;
  const last = events[events.length - 1]?.ts ?? null;
  return {
    date,
    id,
    startedAt: started?.ts ?? first,
    endedAt: last,
    durationMs: first && last ? Date.parse(last) - Date.parse(first) : null,
    owner: typeof started?.owner === 'boolean' ? started.owner : null,
    region: typeof started?.region === 'string' ? started.region : null,
    browser: typeof started?.browser === 'string' ? started.browser : null,
    userTurns: of('user.transcript').length,
    toolCalls: tools.length,
    toolErrors: tools.filter((e) => e.ok === false).length,
    saves: tools.filter((e) => e.tool === 'save_record' && e.ok === true)
      .length,
    interruptions: of('agent.interrupted').length,
    errors: events.filter((e) => e.level === 'error').length,
    tokens: of('response.done').reduce(
      (n, e) =>
        n + (Number((e.usage as { total_tokens?: number })?.total_tokens) || 0),
      0,
    ),
    avgLatencyMs: latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : null,
    maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
    endReason: typeof ended?.reason === 'string' ? ended.reason : null,
    firstUserText:
      (of('user.transcript')[0]?.text as string | undefined) ?? null,
  };
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}
