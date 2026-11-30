import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { clientIp, RateLimiter } from '../common/rate-limiter';
import { LoggingService } from '../logging/logging.service';
import { LogsService } from './logs.service';

/**
 * Read-only conversation log viewer API. Logs contain visitors' transcripts,
 * so every request needs the LOGS_PASSWORD secret (header x-logs-password).
 * Disabled entirely when the secret isn't set.
 */
@Controller('logs')
export class LogsController {
  private readonly password: Buffer | null;
  /** Failed password attempts per IP: 10 per 15 minutes. */
  private readonly failures = new RateLimiter(10, 15 * 60_000);

  constructor(
    config: ConfigService,
    private readonly logsService: LogsService,
    private readonly logs: LoggingService,
  ) {
    const secret = config.get<string>('LOGS_PASSWORD');
    this.password = secret ? sha256(secret) : null;
  }

  @Get('sessions')
  async sessions(
    @Req() req: Request,
    @Headers('x-logs-password') pw?: string,
    @Query('days') days?: string,
  ) {
    this.authorize(req, pw);
    const n = Math.min(Math.max(Number(days) || 14, 1), 60);
    return this.logsService.listSessions(n);
  }

  @Get('sessions/:date/:id')
  async session(
    @Req() req: Request,
    @Param('date') date: string,
    @Param('id') id: string,
    @Headers('x-logs-password') pw?: string,
  ) {
    this.authorize(req, pw);
    return this.logsService.getSession(date, id);
  }

  private authorize(req: Request, given?: string) {
    if (!this.password) throw new NotFoundException(); // viewer disabled
    const ip = clientIp(req);
    const tooMany = () =>
      new HttpException(
        'Too many wrong passwords. Try again in 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    // Lockout first: once locked, even the right password is refused, so the
    // lockout actually stops guessing.
    if (this.failures.blocked(ip)) throw tooMany();
    if (!given) throw new UnauthorizedException('Password required.');
    // Compare hashes in constant time (equal length, no early exit).
    if (timingSafeEqual(sha256(given), this.password)) return;
    this.failures.allow(ip); // record the failed attempt
    this.logs.server('warn', 'logs.auth_failed', {});
    throw new ForbiddenException('Wrong password.');
  }
}

function sha256(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}
