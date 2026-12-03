// Job Table state machine (design v2 §6.3, checklist V6 + ChatGPT G-points).
// States only move forward. Terminal states never regress. All writes are
// idempotent upserts keyed by job_key; a backward or terminal-regressing
// transition is rejected (returns {ok:false}), never silently "fixed".

export const JOB_STATES = [
  'DISCOVERED',
  'VALIDATED',
  'ACCEPTED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'UNKNOWN',
  'AUDIT_COMPLETE',
  'CLOSED',
];

// Forward order for the happy path; FAILED/UNKNOWN branch off RUNNING.
// AUDIT_COMPLETE only after COMPLETED; CLOSED is final for every path.
const ORDER = {
  DISCOVERED: 0,
  VALIDATED: 1,
  ACCEPTED: 2,
  RUNNING: 3,
  COMPLETED: 4,
  FAILED: 4,
  UNKNOWN: 4,
  AUDIT_COMPLETE: 5,
  CLOSED: 6,
};

const ALLOWED = {
  DISCOVERED: ['VALIDATED'],
  VALIDATED: ['ACCEPTED'],
  ACCEPTED: ['RUNNING', 'FAILED', 'UNKNOWN'], // step-0 failures land here (never ran, still terminal)
  RUNNING: ['COMPLETED', 'FAILED', 'UNKNOWN'],
  COMPLETED: ['AUDIT_COMPLETE'],
  // 022do I2: errored jobs must also reach AUDIT_COMPLETE — the Exporter
  // archives errored instances too, and the audit trail must close.
  FAILED: ['AUDIT_COMPLETE', 'CLOSED'],
  UNKNOWN: ['AUDIT_COMPLETE', 'CLOSED'], // audit yes; back to RUNNING never (human process only)
  AUDIT_COMPLETE: ['CLOSED'],
  CLOSED: [],
};

export function canTransition(from, to) {
  if (from === to) return true; // idempotent re-write of same state
  return (ALLOWED[from] || []).includes(to);
}

export const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'UNKNOWN', 'AUDIT_COMPLETE', 'CLOSED'];

// Pure transition check used by the Job Table writer.
export function transition(current, next) {
  if (!JOB_STATES.includes(next)) return { ok: false, reason: 'BAD_STATE' };
  if (current == null) {
    return next === 'DISCOVERED'
      ? { ok: true, state: next }
      : { ok: false, reason: 'FIRST_MUST_BE_DISCOVERED' };
  }
  if (current === next) return { ok: true, state: next }; // idempotent
  if (!canTransition(current, next)) {
    return { ok: false, reason: 'BACKWARD_OR_ILLEGAL', from: current, to: next };
  }
  if (ORDER[next] < ORDER[current]) {
    return { ok: false, reason: 'BACKWARD_OR_ILLEGAL', from: current, to: next };
  }
  return { ok: true, state: next };
}
