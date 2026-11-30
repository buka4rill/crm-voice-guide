import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { BrowserService } from '../browser/browser.service';
import { EspoService } from '../crm/espo.service';
import { LoggingService } from '../logging/logging.service';
import { LogLevel } from '../logging/log-sink';
import { ToolRunnerService } from './tool-runner.service';

const SESSION_ID = /^[0-9a-f-]{36}$/;
const MAX_EVENTS_PER_BATCH = 200;

interface ClientEvent {
  ts?: string;
  level?: LogLevel;
  event: string;
  [k: string]: unknown;
}

@Controller('sessions')
export class SessionsController {
  constructor(
    private readonly browsers: BrowserService,
    private readonly espo: EspoService,
    private readonly tools: ToolRunnerService,
    private readonly logs: LoggingService,
  ) {}

  /** Starts a browser for this visitor, logged in and on the Opportunities board. */
  @Post()
  async create() {
    const started = Date.now();
    const session = await this.browsers.create();
    try {
      await this.espo.openOpportunities(session.page);
    } catch (e) {
      this.logs.conversation(session.id, 'error', 'session.start_failed', {
        error: (e as Error).message.split('\n')[0],
        ms: Date.now() - started,
      });
      await this.browsers.close(session.id);
      throw e;
    }
    this.logs.conversation(session.id, 'info', 'session.started', {
      liveView: !!session.liveViewUrl,
      ms: Date.now() - started,
    });
    return { sessionId: session.id, liveViewUrl: session.liveViewUrl };
  }

  @Post(':id/tools/:name')
  @HttpCode(200)
  runTool(
    @Param('id') id: string,
    @Param('name') name: string,
    @Body() body: { args?: Record<string, unknown> },
  ) {
    return this.tools.run(id, name, body?.args ?? {});
  }

  /**
   * Receives conversation events observed in the browser (transcripts,
   * interruptions, latency, realtime errors). The voice audio itself goes
   * browser <-> OpenAI directly, so the browser is the only place to see it.
   * Accepted even after the browser session closed, so the final batch sent
   * on page unload is kept.
   */
  @Post(':id/events')
  @HttpCode(204)
  events(@Param('id') id: string, @Body() body: { events?: ClientEvent[] }) {
    if (!SESSION_ID.test(id)) throw new BadRequestException('Invalid session id');
    const events = Array.isArray(body?.events) ? body.events.slice(0, MAX_EVENTS_PER_BATCH) : [];
    for (const e of events) {
      if (!e || typeof e.event !== 'string') continue;
      const { level, event, ...data } = e;
      const safeLevel: LogLevel = ['debug', 'info', 'warn', 'error'].includes(level as string)
        ? (level as LogLevel)
        : 'info';
      this.logs.conversation(id, safeLevel, event.slice(0, 64), data, 'client');
      // Surface client-side problems in the server log too.
      if (safeLevel === 'error' || safeLevel === 'warn') {
        this.logs.server(safeLevel, `client.${event.slice(0, 64)}`, { sessionId: id, ...data });
      }
    }
  }

  @Delete(':id')
  @HttpCode(204)
  async close(@Param('id') id: string) {
    this.tools.forget(id);
    await this.browsers.close(id);
    this.logs.conversation(id, 'info', 'session.ended');
  }
}
