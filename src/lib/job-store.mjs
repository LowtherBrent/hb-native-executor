// Job Table persistence (ChatGPT P1: a real store, not just a state function).
// Two stores with identical semantics:
//  - createD1JobStore(db): production adapter over a D1-like binding
//    (prepare/bind/run + first). Claim and transition are single guarded
//    statements, so concurrent writers cannot both win.
//  - createMemoryJobStore(): in-memory twin for local tests.
//
// Claim semantics (Poller atomic claim, ChatGPT P0): claim() inserts the job
// row at DISCOVERED only if absent (INSERT OR IGNORE); exactly one caller
// observes changes===1. Everyone else observes the existing row.

import { transition } from './jobstate.mjs';

export const JOB_TABLE_SQL = {
  create: `CREATE TABLE IF NOT EXISTS jobs (
    job_key TEXT PRIMARY KEY,
    manifest_id TEXT NOT NULL,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  claim: `INSERT OR IGNORE INTO jobs (job_key, manifest_id, state, updated_at) VALUES (?1, ?2, 'DISCOVERED', ?3)`,
  get: `SELECT job_key, manifest_id, state FROM jobs WHERE job_key = ?1`,
  // Guarded transition: the UPDATE only lands if the current state is exactly
  // the expected one — a racing writer that already moved the state makes
  // this a no-op (changes===0), never a silent overwrite.
  transition: `UPDATE jobs SET state = ?3, updated_at = ?4 WHERE job_key = ?1 AND state = ?2`,
  listOpen: `SELECT job_key, manifest_id, state FROM jobs WHERE state NOT IN ('AUDIT_COMPLETE', 'CLOSED')`,
};

const now = () => new Date().toISOString();

export function createD1JobStore(db) {
  return {
    async claim(manifestId) {
      const r = await db.prepare(JOB_TABLE_SQL.claim).bind(manifestId, manifestId, now()).run();
      return r.meta.changes === 1;
    },
    async get(manifestId) {
      const row = await db.prepare(JOB_TABLE_SQL.get).bind(manifestId).first();
      return row ? { state: row.state } : null;
    },
    async transition(manifestId, next) {
      const cur = await this.get(manifestId);
      const t = transition(cur ? cur.state : null, next);
      if (!t.ok) return t;
      if (cur && cur.state === next) return { ok: true, state: next }; // idempotent
      const r = await db.prepare(JOB_TABLE_SQL.transition)
        .bind(manifestId, cur ? cur.state : 'DISCOVERED', next, now()).run();
      if (r.meta.changes !== 1) {
        // Someone else moved it first; re-read and report the real state.
        const after = await this.get(manifestId);
        return after && after.state === next
          ? { ok: true, state: next }
          : { ok: false, reason: 'RACE_LOST', state: after ? after.state : null };
      }
      return { ok: true, state: next };
    },
    async listOpen() {
      const r = await db.prepare(JOB_TABLE_SQL.listOpen).all();
      return (r.results || []).map((row) => ({ manifest_id: row.manifest_id, state: row.state }));
    },
  };
}

export function createMemoryJobStore() {
  const rows = new Map();
  return {
    rows,
    async claim(manifestId) {
      if (rows.has(manifestId)) return false;
      rows.set(manifestId, { state: 'DISCOVERED' });
      return true;
    },
    async get(manifestId) {
      const r = rows.get(manifestId);
      return r ? { state: r.state } : null;
    },
    async transition(manifestId, next) {
      const cur = rows.get(manifestId);
      const t = transition(cur ? cur.state : null, next);
      if (!t.ok) return t;
      rows.set(manifestId, { state: next });
      return { ok: true, state: next };
    },
    async listOpen() {
      return [...rows.entries()]
        .filter(([, r]) => !['AUDIT_COMPLETE', 'CLOSED'].includes(r.state))
        .map(([manifest_id, r]) => ({ manifest_id, state: r.state }));
    },
  };
}
