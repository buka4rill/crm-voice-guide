import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { BrowserService } from '../browser/browser.service';
import { CrmActionError, EspoService, Stage, STAGES } from '../crm/espo.service';
import { TOOL_NAMES, ToolName } from './tools';

export type ToolResult = { ok: true; [k: string]: unknown } | { ok: false; error: string };

/**
 * Executes model tool calls against a visitor's browser. Calls are queued per
 * session so two actions never race on the same page, and failures are
 * returned as data (ok:false) so the model can explain them out loud.
 */
@Injectable()
export class ToolRunnerService {
  private readonly logger = new Logger(ToolRunnerService.name);
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly browsers: BrowserService,
    private readonly espo: EspoService,
  ) {}

  run(sessionId: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (!TOOL_NAMES.includes(name as ToolName)) {
      throw new BadRequestException(`Unknown tool: ${name}`);
    }
    const { page } = this.browsers.get(sessionId);
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.execute(page, name as ToolName, args));
    this.queues.set(sessionId, next);
    return next;
  }

  private async execute(
    page: Parameters<EspoService['readScreen']>[0],
    name: ToolName,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const started = Date.now();
    try {
      let result: Record<string, unknown>;
      switch (name) {
        case 'open_opportunities':
          result = { opportunities: await this.espo.openOpportunities(page) };
          break;
        case 'search_opportunities': {
          const query = String(args.query ?? '').trim();
          if (!query) return { ok: false, error: 'query is required' };
          const matches = await this.espo.searchOpportunities(page, query);
          result = { query, matches, count: matches.length };
          break;
        }
        case 'open_opportunity':
          result = { screen: await this.espo.openOpportunity(page, String(args.id)) };
          break;
        case 'set_stage': {
          const stage = String(args.stage) as Stage;
          if (!STAGES.includes(stage)) return { ok: false, error: `Unknown stage "${stage}"` };
          result = { screen: await this.espo.setStage(page, stage), saved: false };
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
      this.logger.log(`${name} ok (${Date.now() - started}ms)`);
      return { ok: true, ...result };
    } catch (e) {
      const error =
        e instanceof CrmActionError
          ? e.message
          : `The browser action failed: ${(e as Error).message.split('\n')[0]}`;
      this.logger.warn(`${name} failed: ${error}`);
      return { ok: false, error };
    }
  }

  forget(sessionId: string) {
    this.queues.delete(sessionId);
  }
}
