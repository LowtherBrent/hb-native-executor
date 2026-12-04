// Error classification (design v2 §3, V1 reconciliation, 022do narrowing).
// Classes: DETERMINISTIC (never retry the write), TRANSIENT_KNOWN (enumerated
// platform signatures only — 022do: matching must stay narrow), UNKNOWN.
// Marker READS: unknown/transient read errors -> retry the read with backoff.
// batch() EXECUTION: unknown -> halt UNKNOWN, never auto re-drive.

// Deterministic D1/SQLite data-error signatures.
export const DETERMINISTIC_PATTERNS = [
  /UNIQUE constraint failed/i,
  /FOREIGN KEY constraint failed/i,
  /NOT NULL constraint failed/i,
  /CHECK constraint failed/i,
  /datatype mismatch/i,
  /no such table:/i,
  /no such column:/i,
  /syntax error/i,
  /already exists/i,
];

// Enumerated transient signatures — deliberately specific phrases (022do:
// broad words like bare "network" or "internal error" are NOT sufficient).
export const TRANSIENT_PATTERNS = [
  /network connection lost/i,
  /connection reset by peer/i,
  /connection closed/i,
  /operation timed out/i,
  /request timed out/i,
  /service temporarily unavailable/i,
  /temporarily unavailable/i,
  /server is overloaded/i,
  /too many requests/i,
  /\b429\b/, /\b502\b/, /\b503\b/,
];

export function classifyError(err) {
  const msg = String((err && err.message) || err || '');
  for (const p of DETERMINISTIC_PATTERNS) if (p.test(msg)) return 'DETERMINISTIC';
  for (const p of TRANSIENT_PATTERNS) if (p.test(msg)) return 'TRANSIENT_KNOWN';
  return 'UNKNOWN';
}

// "no such table: _job_commits" on a marker READ. Meaning depends on the
// manifest baseline (022do I3): pre-018 baselines -> "no marker yet";
// baselines that include 018 -> IDENTITY_ERROR (the table must exist).
export function isMarkerTableMissing(err) {
  const msg = String((err && err.message) || err || '');
  return /no such table:\s*_job_commits/i.test(msg);
}

export function baselineIncludes018(migrationBaseline) {
  return /(^|[^0-9])018([^0-9]|$)/.test(String(migrationBaseline || ''));
}
