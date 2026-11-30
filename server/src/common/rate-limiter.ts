import type { Request } from 'express';

/**
 * Sliding-window counter per key (e.g. client IP), kept in memory. Fine for a
 * single-instance demo; a multi-instance deployment would need shared storage.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True if the key has used up its limit (does not record a hit). */
  blocked(key: string): boolean {
    const now = Date.now();
    return (
      (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs)
        .length >= this.limit
    );
  }

  /** Records a hit and returns true if it's within the limit. */
  allow(key: string): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter(
      (t) => now - t < this.windowMs,
    );
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.prune(now);
    return true;
  }

  private prune(now: number) {
    for (const [k, times] of this.hits) {
      if (times.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    }
  }
}

/** Client IP; on Fly.io the real address arrives in Fly-Client-IP. */
export function clientIp(req: Request): string {
  const fly = req.headers['fly-client-ip'];
  return (Array.isArray(fly) ? fly[0] : fly) ?? req.ip ?? 'unknown';
}
