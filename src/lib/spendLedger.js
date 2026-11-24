import { kvsGet, kvsSet } from './kvs.js';
import { hashId } from './usage.js';

/**
 * Per-installation write-spend ledger (revised data flow doc §5, pacer slice).
 *
 * Measurement only: one small counter per installation per UTC hour,
 * incremented by the Jira points each ticket write actually spent. It feeds
 * the Tier 2 evidence and any future per-seat envelope — no enforcement reads
 * it yet, by design (caps are a commercial decision, not an engineering one).
 * A TTL bounds every row; a counter failure never fails the ticket.
 */

export const SPEND_TTL = { value: 2, unit: 'HOURS' };

export function spendHour(nowMs) {
  const d = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
}

export function spendKey(installId, nowMs) {
  return `spend:${hashId(installId)}:${spendHour(nowMs)}`;
}

export async function recordWriteSpend(installId, points, nowMs) {
  if (!installId || !Number.isFinite(Number(points)) || Number(points) <= 0) return 0;
  const key = spendKey(installId, nowMs);
  let count = 0;
  try {
    const raw = await kvsGet(key);
    count = Number((raw && raw.points) || 0) || 0;
  } catch (e) {
    return 0;
  }
  const next = count + Number(points);
  try {
    await kvsSet(key, { points: next }, SPEND_TTL);
  } catch (e) {
    // The ledger is telemetry; the ticket already succeeded.
  }
  return next;
}

export async function readHourSpend(installId, nowMs) {
  if (!installId) return 0;
  try {
    const raw = await kvsGet(spendKey(installId, nowMs));
    return Number((raw && raw.points) || 0) || 0;
  } catch (e) {
    return 0;
  }
}
