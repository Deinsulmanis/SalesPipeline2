'use strict';

const DEFAULT_INBOX_DAILY_LIMIT = 40;
const DEFAULT_INBOX_PER_RUN_LIMIT = 5;
// Highest supported per-window cap for one inbox. The scheduler's per-inbox
// bucket ceiling and the Activate Sender gate both read this, so the largest
// value an inbox may be activated with is exactly what a window can deliver.
const MAX_INBOX_PER_RUN_LIMIT = 6;
const DEFAULT_DAILY_CEILING = 120;
const DEFAULT_PER_RUN_CEILING = 15;
// ScaleLab's intended aggregate cold volume: at most this many sends a day
// across its inboxes, whatever the inbox caps or GMAIL_GLOBAL_DAILY_CEILING add
// up to. A maximum only: it never raises a lower ceiling. 170 since 2026-10-23.
// SCALELAB_MAX_DAILY (a whole number) overrides it, so adding an inbox's volume
// is a Railway variable change, not a deploy (owner, 2026-12-07: the three
// scalelabaigroup.com inboxes add 75 → 245). Anything else keeps 170.
const DEFAULT_SCALELAB_MAX_DAILY = 170;

function scalelabMaxDailyFromEnv(env = process.env) {
  const text = String(env?.SCALELAB_MAX_DAILY ?? '').trim();
  return /^\d+$/.test(text) ? Number(text) : DEFAULT_SCALELAB_MAX_DAILY;
}

const SCALELAB_MAX_DAILY = scalelabMaxDailyFromEnv();

function positiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function activeColdSenders(senders = []) {
  return (senders || []).filter(sender => sender && sender.sendEligible);
}

/**
 * Client-aware capacity. Each client gets its own allocation from its own
 * send-eligible inboxes, and the physical scheduler ceiling is their sum:
 *
 *   default client (ScaleLab): min(env ceiling, its eligible inboxes' sum)
 *   managed client C:          min(C's configured client cap, C's eligible sum)
 *
 * GMAIL_GLOBAL_*_CEILING keeps meaning exactly what it meant before managed
 * clients existed: ScaleLab's ceiling. A managed client adds its own capped
 * allocation only while its inboxes are send eligible, so a client whose final
 * send authorization is off contributes 0. With ScaleLab inboxes only, every
 * number below is identical to the single-tenant formula.
 */
function senderCapacity(senders = [], {
  dailyCeiling = DEFAULT_DAILY_CEILING,
  perRunCeiling = DEFAULT_PER_RUN_CEILING,
  env = process.env,
} = {}) {
  const active = activeColdSenders(senders);
  const dailySum = active.reduce((sum, sender) => sum + positiveInt(sender.dailyLimit, 0), 0);
  const perRunSum = active.reduce((sum, sender) => (
    sum + positiveInt(sender.perRunLimit, DEFAULT_INBOX_PER_RUN_LIMIT)
  ), 0);
  const dailyCap = positiveInt(dailyCeiling, DEFAULT_DAILY_CEILING);
  const perRunCap = positiveInt(perRunCeiling, DEFAULT_PER_RUN_CEILING);
  const clientLimits = clientAllocations(active, { dailyCap, perRunCap, env });
  const allocations = Object.values(clientLimits);
  return {
    activeCount: active.length,
    activeIds: active.map(sender => sender.id),
    dailySum,
    perRunSum,
    dailyCeiling: dailyCap,
    perRunCeiling: perRunCap,
    globalDailyLimit: allocations.reduce((sum, item) => sum + item.daily, 0),
    globalPerRunLimit: allocations.reduce((sum, item) => sum + item.perRun, 0),
    clientLimits,
  };
}

function clientAllocations(active, { dailyCap, perRunCap, env }) {
  const { DEFAULT_CLIENT_ID, getClient, listClients } = require('./clients/registry');
  const limits = {};
  for (const client of listClients()) {
    const mine = active.filter(sender => (String(sender.clientId || '').trim() || DEFAULT_CLIENT_ID) === client.id);
    const daily = mine.reduce((sum, sender) => sum + positiveInt(sender.dailyLimit, 0), 0);
    const perRun = mine.reduce((sum, sender) => sum + positiveInt(sender.perRunLimit, DEFAULT_INBOX_PER_RUN_LIMIT), 0);
    if (client.isDefault) {
      limits[client.id] = { daily: Math.min(dailyCap, daily, scalelabMaxDailyFromEnv(env)), perRun: Math.min(perRunCap, perRun) };
    } else {
      const cfg = require('./clients/sender-delegation').effectiveClientCapacity(getClient(client.id), env) || {};
      const capDaily = cfg.dailyCap === null || cfg.dailyCap === undefined ? daily : positiveInt(cfg.dailyCap, 0);
      const capWindow = cfg.windowCap === null || cfg.windowCap === undefined ? perRun : positiveInt(cfg.windowCap, 0);
      limits[client.id] = { daily: Math.min(capDaily, daily), perRun: Math.min(capWindow, perRun) };
    }
  }
  return limits;
}

function capacityFromEnv(senders = [], env = process.env) {
  return senderCapacity(senders, {
    dailyCeiling: env.GMAIL_GLOBAL_DAILY_CEILING || DEFAULT_DAILY_CEILING,
    perRunCeiling: env.GMAIL_GLOBAL_PER_RUN_CEILING || DEFAULT_PER_RUN_CEILING,
    env,
  });
}

module.exports = {
  DEFAULT_INBOX_DAILY_LIMIT, DEFAULT_INBOX_PER_RUN_LIMIT, MAX_INBOX_PER_RUN_LIMIT,
  DEFAULT_DAILY_CEILING, DEFAULT_PER_RUN_CEILING, SCALELAB_MAX_DAILY,
  DEFAULT_SCALELAB_MAX_DAILY, scalelabMaxDailyFromEnv,
  activeColdSenders, senderCapacity, capacityFromEnv,
};
