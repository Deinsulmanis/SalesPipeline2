'use strict';

/**
 * Reply lane (2026-12-02): a reply check that runs alongside a send run.
 *
 * Only one agent pass runs at a time, and a send run lasts about 8 minutes. A
 * prospect reply that arrived after the run's own reply check waited for the
 * run to end: Key2Source (2026-12-02 08:06) waited 5:50 and a 2026-11-27 reply
 * waited 11:48, against a 5-minute target for a draft or an owner SMS.
 *
 * The lane is a check-only agent process (REPLY_LANE=true) that the fast-reply
 * probe starts while a live send run is in its SEND phase, i.e. after the run
 * has printed SEND_PHASE_MARKER. By then the run has committed its mailbox
 * cursor and never writes it again. The lane:
 *   - reads incoming mail only: anything with the SENT or DRAFT label, and
 *     every delivery notice (bounce, delay, sender-auth failure), is left for
 *     the regular check after the run. The send run is still recording its own
 *     sends, and judging one of them early could misfile it as a person's
 *     reply or attach a bounce to the wrong send;
 *   - never moves a mailbox cursor and never writes observer health, so the
 *     regular check re-reads the same window, skips the replies the lane
 *     already recorded (by Gmail message id) and records everything else;
 *   - skips the manual-outbound scan, the reply watchdog, the bounce pass and
 *     the late-reply pass, and sends nothing (CHECK_ONLY is enforced).
 * Lead changes go through the same compare-and-set writes as any other pass,
 * and the send run's final pre-send read sees what the lane recorded.
 *
 * The server keeps the agent slot busy until both processes have exited, so no
 * other pass starts beside the lane. A send window that opens while only the
 * lane is running waits for it (REPLY_LANE_IDLE_WAIT_MS) instead of skipping.
 *
 * Off with SCALELAB_REPLY_LANE_ENABLED=false; on otherwise. It runs only where
 * the fast-reply probe runs (SCALELAB_FAST_REPLY_ENABLED=true).
 */

const { headerValue, parseAddr } = require('./gmail-mailbox-observer');
const { isDeliveryNotice } = require('./delivery-status');

const SEND_PHASE_MARKER = '[send-run] reply observation committed; send phase starting';
const REPLY_LANE_IDLE_WAIT_MS = 4 * 60 * 1000;

function replyLaneEnabled(env = process.env) {
  return String(env.SCALELAB_REPLY_LANE_ENABLED || '').trim().toLowerCase() !== 'false';
}

// The messages a lane may judge: incoming mail that is not a delivery notice.
function replyLaneMessages(messages = []) {
  return (messages || []).filter(message => {
    const labels = message?.labelIds || [];
    if (labels.includes('SENT') || labels.includes('DRAFT')) return false;
    const from = parseAddr(headerValue(message?.payload, 'From'));
    return !isDeliveryNotice(message?.payload || {}, from || '');
  });
}

// The observation a lane plans from: incoming mail only, with no gap or
// catch-up evidence (the regular check records those against the cursor).
function replyLaneObservation(observed = {}) {
  return { ...observed, messages: replyLaneMessages(observed.messages), unavailable: [], recovered: false };
}

// Whether a lane may read this mailbox now: only a plain incremental read.
// Bootstrap, a recovery or an incomplete read is left to the regular check.
function replyLaneMayPlan(observed = {}) {
  return observed.mode === 'history' && !observed.recovery && !observed.recovered
    && !observed.historyIncomplete && observed.trustworthy !== false;
}

function replyLaneSenderIds(env = process.env) {
  return new Set(String(env.REPLY_LANE_SENDER_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
}

// When a lane may start. Pure.
function replyLaneVerdict({ enabled = true, agent = {}, laneRunning = false, senderIds = [] } = {}) {
  if (!enabled) return { start: false, reason: 'disabled' };
  if (laneRunning) return { start: false, reason: 'lane_running' };
  if (!agent.running || !agent.childActive) return { start: false, reason: 'no_send_run' };
  if (agent.kind !== 'send' || agent.dryRun) return { start: false, reason: 'not_a_live_send_run' };
  if (!agent.sendPhaseAt) return { start: false, reason: 'send_run_still_checking_replies' };
  if (!senderIds.length) return { start: false, reason: 'no_inboxes' };
  return { start: true, reason: 'send_phase' };
}

// The lane's process. spawnProcess(env) returns a child process (an
// EventEmitter with kill()); readAgent() describes the agent slot.
function createReplyLane({ spawnProcess, readAgent, onExit = () => {}, env = process.env,
  now = () => new Date() }) {
  const state = { running: false, startedAt: null, exitCode: null, child: null, senderIds: [] };
  let waiters = [];

  const finish = code => {
    if (!state.running) return;
    state.running = false;
    state.exitCode = code;
    state.child = null;
    onExit(code);
    const done = waiters;
    waiters = [];
    for (const resolve of done) resolve(true);
  };

  function start(senderIds = []) {
    const ids = [...new Set((senderIds || []).map(id => String(id || '').trim()).filter(Boolean))];
    const verdict = replyLaneVerdict({ enabled: replyLaneEnabled(env), agent: readAgent(),
      laneRunning: state.running, senderIds: ids });
    if (!verdict.start) return verdict;
    const child = spawnProcess({ DRY_RUN: 'false', CHECK_ONLY: 'true', REPLY_LANE: 'true',
      FAST_REPLY_TRIGGER: 'true', REPLY_LANE_SENDER_IDS: ids.join(',') });
    Object.assign(state, { running: true, startedAt: now().toISOString(), exitCode: null, child, senderIds: ids });
    child.on('exit', code => finish(code));
    // A process that could not start emits 'error' and may never emit 'exit'.
    child.on('error', () => finish(null));
    return verdict;
  }

  // Resolves true once no lane is running, or false after timeoutMs.
  function idle(timeoutMs = REPLY_LANE_IDLE_WAIT_MS) {
    if (!state.running) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => { waiters = waiters.filter(item => item !== done); resolve(false); }, timeoutMs);
      waiters.push(done);
    });
  }

  function stop() {
    if (state.child) state.child.kill('SIGTERM');
  }

  return {
    start, idle, stop,
    get running() { return state.running; },
    snapshot: () => ({ running: state.running, startedAt: state.startedAt, exitCode: state.exitCode,
      inboxes: state.senderIds.length }),
  };
}

module.exports = {
  SEND_PHASE_MARKER, REPLY_LANE_IDLE_WAIT_MS,
  replyLaneEnabled, replyLaneMessages, replyLaneObservation, replyLaneMayPlan, replyLaneSenderIds,
  replyLaneVerdict, createReplyLane,
};
