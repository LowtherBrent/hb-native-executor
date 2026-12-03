// Pre-registered design parameters (Decision D2: Workers Free conservative
// baseline is the design standard; Paid capacity is headroom only).
// Paid dependency: NONE. Every value below is chosen to fit Free-baseline
// discipline; if a future change needs a Paid-only value it must be added to
// PAID_DEPENDENCIES with official limit, actual value, evidence and fallback.

export const PARAMS = {
  MAX_STATEMENTS_PER_BATCH: 50,        // conservative batch size
  MAX_STATEMENT_BYTES: 50_000,         // per single SQL statement
  MAX_BATCH_PAYLOAD_BYTES: 400_000,    // whole batch payload
  STEP_TIMEOUT_SECONDS: 60,            // per Workflow step (design value)
  STEP_RETRY_LIMIT: 3,                 // only for TRANSIENT_KNOWN outcomes
  STEP_RETRY_DELAY_SECONDS: 10,
  POLL_INTERVAL_MINUTES: 5,            // Poller cron cadence
  MARKER_READ_RETRIES: 3,              // V1: read failures retry, never guess
  EXPORT_DEADLINE_HOURS: 72,           // N2: export well inside retention window
};

export const PAID_DEPENDENCIES = [];   // empty by design (D2)
