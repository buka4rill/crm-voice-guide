import { BadRequestException, Injectable } from '@nestjs/common';
import { BrowserService } from '../browser/browser.service';
import { LoggingService } from '../logging/logging.service';
import {
  CrmActionError,
  EspoService,
  Stage,
  STAGES,
} from '../crm/espo.service';
import { ServerToolName as ToolName, TOOL_NAMES } from './tools';

/**
 * "Speaker Bulk Order 1253" -> "Speaker Bulk Order": drops numbers and
 * punctuation-only tokens. Returns '' if nothing useful is left.
 */
export function broaderQuery(query: string): string {
  return query
    .split(/\s+/)
    .filter((w) => /[a-z]/i.test(w) && !/\d/.test(w))
    .map((w) => w.replace(/[^\p{L}\p{N}&+'-]/gu, ''))
    .filter((w) => w.length > 1)
    .join(' ');
}

/** Lowercase letters and digits only: "Speaker Bulk Order #1235" -> "speakerbulkorder1235". */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export type ToolResult =
  { ok: true; [k: string]: unknown } | { ok: false; error: string };

/**
 * Executes model tool calls against a visitor's browser. Calls are queued per
 * session so two actions never race on the same page, and failures are
 * returned as data (ok:false) so the model can explain them out loud.
 */
@Injectable()
export class ToolRunnerService {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly browsers: BrowserService,
    private readonly espo: EspoService,
    private readonly logs: LoggingService,
  ) {}

  run(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    if (!TOOL_NAMES.includes(name as ToolName)) {
      throw new BadRequestException(`Unknown tool: ${name}`);
    }
    const { page } = this.browsers.get(sessionId);
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.timed(sessionId, page, name as ToolName, args));
    this.queues.set(sessionId, next);
    return next;
  }

  /** Runs a tool and records one structured `tool.call` entry for it. */
  private async timed(
    sessionId: string,
    page: Parameters<EspoService['readScreen']>[0],
    name: ToolName,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const started = Date.now();
    const result = await this.execute(page, name, args);
    const screen = (
      result as { screen?: { view?: string; opportunity?: unknown } }
    ).screen;
    this.logs.conversation(
      sessionId,
      result.ok ? 'info' : 'warn',
      'tool.call',
      {
        tool: name,
        args,
        ok: result.ok,
        ms: Date.now() - started,
        ...(result.ok
          ? {
              view: screen?.view,
              opportunity: screen?.opportunity,
              count: (result as { count?: number }).count,
            }
          : { error: result.error }),
      },
    );
    return result;
  }

  private async execute(
    page: Parameters<EspoService['readScreen']>[0],
    name: ToolName,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    try {
      let result: Record<string, unknown>;
      switch (name) {
        case 'open_opportunities':
          result = { opportunities: await this.espo.openOpportunities(page) };
          break;
        case 'search_opportunities': {
          const query = String(args.query ?? '').trim();
          if (!query) return { ok: false, error: 'query is required' };
          // Spoken names lose punctuation ("Bulk Order 1235" vs the real
          // "Bulk Order #1235") and numbers get misheard. For queries with
          // numbers, search once by the words only, then match the full query
          // ignoring punctuation, so "1235" matches "#1235" but "1253" doesn't.
          const broader = broaderQuery(query);
          if (/\d/.test(query) && broader && broader !== query) {
            const candidates = await this.espo.searchOpportunities(
              page,
              broader,
            );
            const exact = candidates.filter((m) =>
              normalize(m.name).includes(normalize(query)),
            );
            result =
              exact.length > 0
                ? {
                    query,
                    matches: exact,
                    count: exact.length,
                    exactMatch: true,
                  }
                : {
                    query,
                    matches: candidates,
                    count: candidates.length,
                    exactMatch: false,
                    note:
                      candidates.length > 0
                        ? `Nothing matched "${query}" exactly; these match "${broader}". Ask the user which one they meant before opening it.`
                        : `Nothing matched "${query}" or "${broader}".`,
                  };
          } else {
            const matches = await this.espo.searchOpportunities(page, query);
            result = { query, matches, count: matches.length };
          }
          break;
        }
        case 'open_opportunity':
          result = {
            screen: await this.espo.openOpportunity(page, String(args.id)),
          };
          break;
        case 'set_stage': {
          const stage = String(args.stage) as Stage;
          if (!STAGES.includes(stage))
            return { ok: false, error: `Unknown stage "${stage}"` };
          result = {
            screen: await this.espo.setStage(page, stage),
            saved: false,
          };
          break;
        }
        case 'save_record':
          result = { screen: await this.espo.save(page), saved: true };
          break;
        case 'cancel_edit':
          result = { screen: await this.espo.cancelEdit(page) };
          break;
        case 'read_screen':
          result = { screen: await this.espo.readScreen(page) };
          break;
      }
      return { ok: true, ...result };
    } catch (e) {
      const error =
        e instanceof CrmActionError
          ? e.message
          : `The browser action failed: ${(e as Error).message.split('\n')[0]}`;
      return { ok: false, error };
    }
  }

  forget(sessionId: string) {
    this.queues.delete(sessionId);
  }
}
