// Executor core (design v2 §3/§4/§6.1; 022do B1/I1 + ChatGPT P0/P1).
//
// Step 0 — before ANY write, the Executor itself verifies (never trusting the
// Poller or any caller):
//   1. sha256(manifest raw bytes) === approved anchor (Secret, Q1)
//   2. manifest passes the frozen §7.2 schema validation
//   3. target identity three-way check (I1)
// Per batch (each batch is ONE Workflow step in the deployed form):
//   4. sha256(batch file bytes) === manifest batch.sha256, and the payload's
//      declared payload_hash === manifest batch.payload_hash (B1: a swapped,
//      self-consistent fake batch fails here)
//   5. Free-baseline params enforced at runtime (ChatGPT P1): statement
//      count, statement size, payload size vs params.mjs
//   6. readback-based batch execution (batch-executor.mjs)
// Halt semantics: DATA_ERROR/MARKER_MISMATCH/IDENTITY_ERROR -> FAILED;
// UNKNOWN -> UNKNOWN; TRANSIENT -> thrown for the Workflow step retry policy.

import { executeBatch } from './batch-executor.mjs';
import { validateManifest, jobKey } from './manifest.mjs';
import { checkTargetIdentity } from './identity.mjs';
import { baselineIncludes018 } from './errors.mjs';
import { PARAMS } from './params.mjs';
import { utf8ByteLength } from './bytes.mjs';

export async function step0Verify(deps, { manifest, manifestRawBytes }) {
  // deps: { sha256, approvedAnchorSha256, deployment, readIdentityRow }
  const sha = await deps.sha256(manifestRawBytes);
  if (!deps.approvedAnchorSha256 || sha !== deps.approvedAnchorSha256) {
    return { ok: false, reason: 'ANCHOR_MISMATCH' };
  }
  const v = validateManifest(manifest);
  if (!v.ok) return { ok: false, reason: 'MANIFEST_INVALID', errs: v.errs };
  const id = await checkTargetIdentity({
    deployment: deps.deployment,
    readIdentityRow: deps.readIdentityRow,
    manifest,
  });
  if (!id.ok) return { ok: false, reason: 'IDENTITY_ERROR', detail: id };
  return { ok: true };
}

export async function stepBatch(deps, manifest, batch, payload) {
  // payload: { bytes, payload_hash, unit_count, statements[] }
  const fileSha = await deps.sha256(payload.bytes);
  if (fileSha !== batch.sha256) return { outcome: 'DATA_ERROR', reason: 'BATCH_FILE_HASH_MISMATCH' };
  if (payload.payload_hash !== batch.payload_hash) return { outcome: 'DATA_ERROR', reason: 'PAYLOAD_HASH_MISMATCH' };
  if (payload.unit_count !== batch.unit_count) return { outcome: 'DATA_ERROR', reason: 'UNIT_COUNT_MISMATCH' };

  // Runtime enforcement of the Free-baseline params (D2).
  if (payload.statements.length > PARAMS.MAX_STATEMENTS_PER_BATCH) {
    return { outcome: 'DATA_ERROR', reason: 'PARAM_STATEMENTS_PER_BATCH' };
  }
  if (utf8ByteLength(payload.bytes) > PARAMS.MAX_BATCH_PAYLOAD_BYTES) {
    return { outcome: 'DATA_ERROR', reason: 'PARAM_PAYLOAD_BYTES' };
  }
  for (const s of payload.statements) {
    const sqlText = typeof s === 'string' ? s : s.sql;
    if (utf8ByteLength(sqlText) > PARAMS.MAX_STATEMENT_BYTES) {
      return { outcome: 'DATA_ERROR', reason: 'PARAM_STATEMENT_BYTES' };
    }
  }

  return executeBatch(deps.targetDb, {
    manifest_id: manifest.manifest_id,
    batch_id: batch.batch_id,
    job_key: jobKey(manifest.manifest_id, batch.batch_id),
    payload_hash: batch.payload_hash,
    unit_count: batch.unit_count,
    statements: payload.statements,
    markerTableExpected: baselineIncludes018(manifest.migration_baseline),
  });
}

// Local/test driver: runs step 0 then each batch as its own step, in manifest
// array order only. The deployed Workflow calls stepBatch once per step.do().
export async function runManifest(deps, { manifest, manifestRawBytes, payloads }) {
  const s0 = await step0Verify(deps, { manifest, manifestRawBytes });
  if (!s0.ok) {
    await deps.jobStore.transition(manifest.manifest_id, 'FAILED');
    return { outcome: 'FAILED', reason: s0.reason, detail: s0 };
  }
  await deps.jobStore.transition(manifest.manifest_id, 'RUNNING');
  const results = [];
  for (const b of manifest.batches) {
    const payload = payloads.get(b.batch_id);
    if (!payload) {
      await deps.jobStore.transition(manifest.manifest_id, 'FAILED');
      return { outcome: 'FAILED', reason: 'PAYLOAD_MISSING', batch_id: b.batch_id, results };
    }
    const r = await stepBatch(deps, manifest, b, payload);
    results.push({ batch_id: b.batch_id, outcome: r.outcome });
    if (r.outcome === 'TRANSIENT') {
      const err = new Error('TRANSIENT_STEP_RETRY');
      err.stepOutcome = r;
      throw err;
    }
    if (r.outcome === 'UNKNOWN') {
      await deps.jobStore.transition(manifest.manifest_id, 'UNKNOWN');
      return { outcome: 'UNKNOWN', batch_id: b.batch_id, results };
    }
    if (r.outcome !== 'COMMITTED' && r.outcome !== 'ALREADY_COMMITTED') {
      await deps.jobStore.transition(manifest.manifest_id, 'FAILED');
      return { outcome: 'FAILED', reason: r.outcome, batch_id: b.batch_id, results };
    }
  }
  await deps.jobStore.transition(manifest.manifest_id, 'COMPLETED');
  return { outcome: 'COMPLETED', results };
}
