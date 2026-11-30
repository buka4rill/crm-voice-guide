import type { Request } from 'express';

/** Fly.io edge regions -> nearby city, for readable logs. */
const FLY_REGIONS: Record<string, string> = {
  ams: 'Amsterdam',
  arn: 'Stockholm',
  cdg: 'Paris',
  fra: 'Frankfurt',
  lhr: 'London',
  waw: 'Warsaw',
  mad: 'Madrid',
  otp: 'Bucharest',
  iad: 'Ashburn (US East)',
  ewr: 'New Jersey',
  ord: 'Chicago',
  dfw: 'Dallas',
  lax: 'Los Angeles',
  sjc: 'San Jose',
  sea: 'Seattle',
  yyz: 'Toronto',
  gru: 'São Paulo',
  bom: 'Mumbai',
  sin: 'Singapore',
  nrt: 'Tokyo',
  syd: 'Sydney',
  jnb: 'Johannesburg',
};

export interface VisitorInfo {
  /** Fly edge region that received the request (nearest to the visitor), e.g. "fra (Frankfurt)". */
  region: string;
  /** Short browser + OS, e.g. "Chrome 142 / Windows". */
  browser: string;
}

/**
 * Coarse, non-identifying info about who started a session: no IP address is
 * logged, only the nearest Fly edge city and the browser family.
 */
export function visitorInfo(req: Request): VisitorInfo {
  const code = String(req.headers['fly-region'] ?? '').toLowerCase();
  const region = code
    ? `${code}${FLY_REGIONS[code] ? ` (${FLY_REGIONS[code]})` : ''}`
    : 'local';
  return {
    region,
    browser: summarizeUserAgent(String(req.headers['user-agent'] ?? '')),
  };
}

function summarizeUserAgent(ua: string): string {
  const browser =
    (/Edg\/(\d+)/.exec(ua) && `Edge ${/Edg\/(\d+)/.exec(ua)![1]}`) ||
    (/OPR\/(\d+)/.exec(ua) && `Opera ${/OPR\/(\d+)/.exec(ua)![1]}`) ||
    (/Firefox\/(\d+)/.exec(ua) && `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`) ||
    (/Chrome\/(\d+)/.exec(ua) && `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`) ||
    (/Version\/(\d+).*Safari/.exec(ua) &&
      `Safari ${/Version\/(\d+)/.exec(ua)![1]}`) ||
    'other browser';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'other OS';
  return `${browser} / ${os}`;
}
