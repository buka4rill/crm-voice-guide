import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggingService } from '../logging/logging.service';
import type { VisitorInfo } from './visitor';

/**
 * Phone push notification (via ntfy, https://ntfy.sh) when someone other than
 * the owner starts a voice session, e.g. a reviewer trying the demo.
 *
 * Enabled only when NTFY_TOPIC is set (a Fly secret: the topic name works like
 * a password, since anyone who knows it can read the notifications). Sends no
 * transcripts: just time, approximate region and browser. Never blocks or
 * breaks the session it reports on.
 */
@Injectable()
export class NotifierService {
  private readonly topicUrl: string | null;
  private readonly appUrl: string;

  constructor(
    config: ConfigService,
    private readonly logs: LoggingService,
  ) {
    const topic = config.get<string>('NTFY_TOPIC');
    const server = (
      config.get<string>('NTFY_SERVER') ?? 'https://ntfy.sh'
    ).replace(/\/$/, '');
    this.topicUrl = topic ? `${server}/${encodeURIComponent(topic)}` : null;
    this.appUrl = (
      config.get<string>('PUBLIC_URL') ?? 'https://crm-voice-guide.fly.dev'
    ).replace(/\/$/, '');
  }

  /** Fire-and-forget: notify that a visitor (non-owner) session started. */
  visitorSessionStarted(sessionId: string, visitor: VisitorInfo) {
    if (!this.topicUrl) return;
    const time = new Date().toISOString().slice(11, 16);
    void this.send({
      title: 'Someone is trying your CRM voice demo',
      body: `${time} UTC · ${visitor.region} · ${visitor.browser}`,
      click: `${this.appUrl}/logs`,
      sessionId,
    });
  }

  private async send(n: {
    title: string;
    body: string;
    click: string;
    sessionId: string;
  }) {
    try {
      const res = await fetch(this.topicUrl!, {
        method: 'POST',
        body: n.body,
        headers: {
          // ntfy reads these headers; non-ASCII isn't allowed in headers.
          Title: n.title,
          Tags: 'telephone_receiver',
          Priority: 'high',
          Click: n.click,
        },
        signal: AbortSignal.timeout(5_000),
      });
      this.logs.server(res.ok ? 'info' : 'warn', 'notify.sent', {
        sessionId: n.sessionId,
        status: res.status,
      });
    } catch (e) {
      this.logs.server('warn', 'notify.failed', {
        sessionId: n.sessionId,
        error: (e as Error).message,
      });
    }
  }
}
