/**
 * Client for the long-running slop-scorer service on Contabo Coolify
 * (Hub intake a33bfa18, phase 2). The Lambda calls the scorer over HTTPS with
 * a Bearer token; when the service is down the caller reports
 * "score unavailable" instead of crashing.
 *
 * The metric is voi-slop-detect-380M, the same checker the `slop-detect` CLI
 * runs. Score text and the non-English skip mirror the CLI exactly
 * (cli/src/commands/promotion.mjs): subject+body for email channels, body for
 * social/other; Cyrillic-heavy text is not gated by the English-only model.
 */

import { DEFAULT_SLOP_THRESHOLD, type PromoUnit } from './model';
import { readRuntimeSecret } from '../secrets/reader';

/** Channels whose draft copy reads as subject+body (mirrors the CLI). */
const EMAIL_SCORE_CHANNELS = new Set([
  'alexey-substack',
  'dtc-newsletter',
  'maven-broadcast',
  'aishl-newsletter',
  'email',
]);

/** Name of the DataOps secret holding the scorer Bearer token. */
export const SLOP_SCORER_TOKEN_SECRET = 'promotion.slop-scorer-token';

/** Exact draft text passed to the scorer: subject+body for email, body otherwise. */
export function scoreTextForUnit(unit: Pick<PromoUnit, 'title' | 'body' | 'channel'>): string {
  const body = String(unit?.body || '').trim();
  if (!body) return '';
  if (EMAIL_SCORE_CHANNELS.has(String(unit?.channel || ''))) {
    const title = String(unit?.title || '').trim();
    return title ? `${title}\n\n${body}` : body;
  }
  return body;
}

/** Russian/mixed Cyrillic text scores meaninglessly on the English-only model. */
export function isNonEnglishText(text: string): boolean {
  const value = String(text || '');
  const cyrillic = (value.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyrillic === 0) return false;
  const letters = (value.match(/\p{L}/gu) || []).length;
  return cyrillic >= 20 || (letters > 0 && cyrillic / letters >= 0.1);
}

export interface SlopServiceResult {
  score: number;
  meanScore?: number;
  band?: string;
  threshold: number;
  pass: boolean;
  hardTells?: Record<string, number>;
  softTells?: Record<string, number>;
}

export interface SlopScorerConfig {
  url: string;
  readToken: () => Promise<string>;
}

/** Scorer config from the environment, falling back to the secrets store for the token. */
export function slopScorerConfig(env: NodeJS.ProcessEnv = process.env): SlopScorerConfig | null {
  const url = String(env.SLOP_SCORER_URL || '').trim().replace(/\/$/, '');
  if (!url) return null;
  const inline = String(env.SLOP_SCORER_TOKEN || '').trim();
  return {
    url,
    readToken: async () => inline || readRuntimeSecret(SLOP_SCORER_TOKEN_SECRET),
  };
}

/** The scorer cannot produce a score right now (down, slow, or misconfigured). */
export class SlopScorerError extends Error {
  readonly code: 'unavailable' | 'not_configured' | 'rejected';
  constructor(code: SlopScorerError['code'], message: string) {
    super(message);
    this.name = 'SlopScorerError';
    this.code = code;
  }
}

const SLOP_SCORER_TIMEOUT_MS = 60_000;

function tellsMap(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const count = Number(raw);
    if (key.trim() && Number.isInteger(count) && count > 0) out[key.trim()] = count;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Score text through the Contabo scorer service. Throws SlopScorerError with
 * code 'unavailable' when the service is down, slow, or answers badly — the
 * caller must report "score unavailable" and leave the stored score alone.
 */
export async function scoreViaService(
  text: string,
  config: SlopScorerConfig,
  options: { threshold?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<SlopServiceResult> {
  const threshold = options.threshold ?? DEFAULT_SLOP_THRESHOLD;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new SlopScorerError('rejected', 'threshold must be a number in (0, 1]');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let token: string;
  try {
    token = await config.readToken();
  } catch {
    throw new SlopScorerError('not_configured', 'The slop scorer token is not configured');
  }
  if (!token.trim()) throw new SlopScorerError('not_configured', 'The slop scorer token is not configured');
  let response: Response;
  try {
    response = await fetchImpl(`${config.url}/score`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token.trim()}` },
      body: JSON.stringify({ text, threshold }),
      signal: AbortSignal.timeout(options.timeoutMs ?? SLOP_SCORER_TIMEOUT_MS),
    });
  } catch {
    throw new SlopScorerError('unavailable', 'The slop scorer is down or unreachable');
  }
  if (response.status === 401 || response.status === 403) {
    throw new SlopScorerError('not_configured', 'The slop scorer refused the token');
  }
  if (response.status === 400 || response.status === 413 || response.status === 422) {
    throw new SlopScorerError('rejected', 'The slop scorer rejected the text');
  }
  if (!response.ok) throw new SlopScorerError('unavailable', 'The slop scorer answered with an error');
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new SlopScorerError('unavailable', 'The slop scorer answered invalid JSON');
  }
  const score = Number(payload.score);
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw new SlopScorerError('unavailable', 'The slop scorer answered an invalid score');
  }
  const thresholdOut = Number(payload.threshold);
  return {
    score,
    ...(Number.isFinite(Number(payload.mean_score)) ? { meanScore: Number(payload.mean_score) } : {}),
    ...(typeof payload.band === 'string' && payload.band ? { band: payload.band } : {}),
    threshold: Number.isFinite(thresholdOut) && thresholdOut > 0 && thresholdOut <= 1 ? thresholdOut : threshold,
    pass: payload.pass === true,
    ...(tellsMap(payload.hard_tells) ? { hardTells: tellsMap(payload.hard_tells) } : {}),
    ...(tellsMap(payload.soft_tells) ? { softTells: tellsMap(payload.soft_tells) } : {}),
  };
}
