import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Browserbase from '@browserbasehq/sdk';
import { chromium, Browser, Page } from 'playwright-core';
import { randomUUID } from 'crypto';

export interface BrowserSession {
  id: string;
  browser: Browser;
  page: Page;
  /** Embeddable live view (Browserbase only). Null when running a local browser. */
  liveViewUrl: string | null;
  bbSessionId?: string;
  createdAt: number;
  lastUsed: number;
  /** Realtime tokens issued for this session (capped to stop token farming). */
  tokensIssued: number;
}

const IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Owns one remote (Browserbase) or local (Chrome) browser per visitor.
 * Each reviewer opening the demo gets an isolated browser, so concurrent
 * testers never drive the same page.
 */
@Injectable()
export class BrowserService implements OnModuleDestroy {
  private readonly logger = new Logger(BrowserService.name);
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly bb?: Browserbase;
  private readonly sweeper: NodeJS.Timeout;
  /** Hard cap on a session's life, however active it is (public demo cost control). */
  readonly maxLifetimeMs: number;

  constructor(private readonly config: ConfigService) {
    this.maxLifetimeMs =
      Number(config.get('SESSION_MAX_MINUTES') ?? 15) * 60_000;
    const apiKey = config.get<string>('BROWSERBASE_API_KEY');
    if (apiKey) this.bb = new Browserbase({ apiKey });
    else
      this.logger.warn(
        'BROWSERBASE_API_KEY not set: using a local Chrome window (no embedded live view).',
      );
    this.sweeper = setInterval(() => void this.closeIdle(), 60_000);
  }

  async create(): Promise<BrowserSession> {
    const id = randomUUID();
    let browser: Browser;
    let page: Page;
    let liveViewUrl: string | null = null;
    let bbSessionId: string | undefined;

    if (this.bb) {
      const projectId = this.config.get<string>('BROWSERBASE_PROJECT_ID');
      const bbSession = await this.bb.sessions.create({
        ...(projectId ? { projectId } : {}),
        browserSettings: { viewport: { width: 1280, height: 800 } },
        // keepAlive off: Browserbase ends the session when our connection
        // drops, so a crash or redeploy can't leave a browser running.
        keepAlive: false,
        // Keep the browser close to the server (Fly region) to cut latency.
        region: (this.config.get<string>('BROWSERBASE_REGION') ??
          'us-west-2') as
          'us-west-2' | 'us-east-1' | 'eu-central-1' | 'ap-southeast-1',
      });
      bbSessionId = bbSession.id;
      browser = await chromium.connectOverCDP(bbSession.connectUrl);
      const context = browser.contexts()[0];
      page = context.pages()[0] ?? (await context.newPage());
      const live = await this.bb.sessions.debug(bbSession.id);
      liveViewUrl = `${live.debuggerFullscreenUrl}&navbar=false`;
    } else {
      browser = await chromium.launch({
        headless: false,
        channel: this.config.get<string>('LOCAL_BROWSER_CHANNEL') ?? 'chrome',
      });
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      page = await context.newPage();
    }

    const session: BrowserSession = {
      id,
      browser,
      page,
      liveViewUrl,
      bbSessionId,
      createdAt: Date.now(),
      lastUsed: Date.now(),
      tokensIssued: 0,
    };
    this.sessions.set(id, session);
    this.logger.log(`Browser session ${id} created`);
    return session;
  }

  get(id: string): BrowserSession {
    const s = this.sessions.get(id);
    if (!s) throw new NotFoundException('Browser session not found or expired');
    s.lastUsed = Date.now();
    return s;
  }

  async close(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    await s.browser.close().catch(() => undefined);
    if (this.bb && s.bbSessionId) {
      await this.bb.sessions
        .update(s.bbSessionId, {
          status: 'REQUEST_RELEASE',
          ...(this.config.get('BROWSERBASE_PROJECT_ID')
            ? { projectId: this.config.get<string>('BROWSERBASE_PROJECT_ID') }
            : {}),
        })
        .catch(() => undefined);
    }
    this.logger.log(`Browser session ${id} closed`);
  }

  /** Number of browsers currently open. */
  get count(): number {
    return this.sessions.size;
  }

  /** Like get(), but returns undefined instead of throwing. */
  find(id: string): BrowserSession | undefined {
    return this.sessions.get(id);
  }

  private async closeIdle() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (
        now - s.lastUsed > IDLE_TIMEOUT_MS ||
        now - s.createdAt > this.maxLifetimeMs
      ) {
        await this.close(s.id);
      }
    }
  }

  async onModuleDestroy() {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
