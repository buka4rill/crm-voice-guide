import { Controller, Get } from '@nestjs/common';
import { BrowserService } from './browser/browser.service';

/** Liveness check for the hosting platform (Fly.io http_service check). */
@Controller('health')
export class HealthController {
  constructor(private readonly browsers: BrowserService) {}

  @Get()
  health() {
    return { ok: true, sessions: this.browsers.count };
  }
}
