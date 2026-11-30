import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { BrowserService } from '../browser/browser.service';
import { clientIp, RateLimiter } from '../common/rate-limiter';
import { visitorInfo } from '../common/visitor';
import { NotifierService } from '../common/notifier.service';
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
  private readonly perIp: RateLimiter;
  private readonly maxConcurrent: number;

  constructor(
    private readonly browsers: BrowserService,
    private readonly espo: EspoService,
    private readonly tools: ToolRunnerService,
    private readonly logs: LoggingService,
    private readonly notifier: NotifierService,
    config: ConfigService,
  ) {
    this.perIp = new RateLimiter(
      Number(config.get('SESSIONS_PER_IP_PER_10_MIN') ?? 6),
      10 * 60_000,
    );
    this.maxConcurrent = Number(config.get('MAX_CONCURRENT_SESSIONS') ?? 3);
  }

  /** Starts a browser for this visitor, logged in and on the Opportunities board. */
  @Post()
  async create(@Req() req: Request, @Body() body: { owner?: boolean }) {
    const ip = clientIp(req); // used in memory for rate limiting only, never logged
    // Who started this session: the owner's own browser (?me=1) or a visitor.
    const visitor = { owner: body?.owner === true, ...visitorInfo(req) };
    // Public demo cost control: each session costs Browserbase + OpenAI time.
    if (!this.perIp.allow(ip)) {
      this.logs.server('warn', 'session.rate_limited', visitor);
      throw new HttpException(
        'Too many sessions from your network. Please wait a few minutes and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.browsers.count >= this.maxConcurrent) {
      this.logs.server('warn', 'session.capacity_full', {
        ...visitor,
        open: this.browsers.count,
      });
      throw new ServiceUnavailableException(
        'The demo is busy with other visitors right now. Please try again in a minute.',
      );
    }
    const started = Date.now();
    let session: Awaited<ReturnType<BrowserService['create']>>;
    try {
      session = await this.browsers.create();
    } catch (e) {
      this.logs.server('error', 'session.browser_failed', {
        ...visitor,
        error: (e as Error).message,
      });
      throw new ServiceUnavailableException(
        "Couldn't start a browser for the demo. Please try again in a minute.",
      );
    }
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
      ...visitor,
      liveView: !!session.liveViewUrl,
      ms: Date.now() - started,
    });
    // Phone push for anyone who isn't the owner (e.g. a reviewer). Async.
    if (!visitor.owner)
      this.notifier.visitorSessionStarted(session.id, visitor);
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
  events(
    @Param('id') id: string,
    @Body() body: { events?: ClientEvent[]; sentAt?: string },
  ) {
    if (!SESSION_ID.test(id))
      throw new BadRequestException('Invalid session id');
    const events = Array.isArray(body?.events)
      ? body.events.slice(0, MAX_EVENTS_PER_BATCH)
      : [];
    // The visitor's computer clock can be seconds off. Shift its timestamps
    // onto server time so one conversation file reads in true order.
    // (Includes the batch's network delay, ~0.1 s, which is fine for logs.)
    const sentAt = Date.parse(body?.sentAt ?? '');
    const skewMs = Number.isFinite(sentAt) ? Date.now() - sentAt : 0;
    const usableSkew = Math.abs(skewMs) < 24 * 3600_000;
    for (const e of events) {
      if (!e || typeof e.event !== 'string') continue;
      const { level, event, ts, ...rest } = e;
      const clientMs = Date.parse(ts ?? '');
      const data: Record<string, unknown> = { ...rest };
      if (Number.isFinite(clientMs)) {
        data.ts = new Date(clientMs + (usableSkew ? skewMs : 0)).toISOString();
        data.clientTs = ts;
      }
      const safeLevel: LogLevel = ['debug', 'info', 'warn', 'error'].includes(
        level as string,
      )
        ? (level as LogLevel)
        : 'info';
      this.logs.conversation(id, safeLevel, event.slice(0, 64), data, 'client');
      // Surface client-side problems in the server log too.
      if (safeLevel === 'error' || safeLevel === 'warn') {
        this.logs.server(safeLevel, `client.${event.slice(0, 64)}`, {
          sessionId: id,
          ...data,
        });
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
