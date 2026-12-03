// Core batch execution (design v2 §3; 022dm R1 + 022dn V1 + 022do B1/B2/I3).
//
// Commit state is decided ONLY by reading back the _job_commits marker row,
// keyed by the composite job_key (manifest_id::batch_id — 022do B2).
// Error text never decides "committed".
// After a SUCCESSFUL executeBatch we STILL read the marker back (ChatGPT P1):
// success without a matching marker is UNKNOWN, not COMMITTED.
//
// db interface (D1-like, mockable):
//   db.readMarker(jobKey)   -> {job_key, payload_hash, unit_count} | null (throws on failure)
//   db.executeBatch(batch)  -> void (throws on failure). The batch MUST include
//                              the _job_commits marker insert (keyed by job_key)
//                              as its last statement, atomically with the writes.
// batch: { manifest_id, batch_id, payload_hash, unit_count, markerTableExpected }

import { classifyError, isMarkerTableMissing } from './errors.mjs';
import { jobKey } from './manifest.mjs';

const READ_DELAYS_MS = [0, 100, 300]; // backoff between marker reads (022do)

async function readMarkerWithRetry(db, key, batch, sleep) {
  let lastErr;
  for (let i = 0; i < READ_DELAYS_MS.length; i++) {
    if (READ_DELAYS_MS[i]) await sleep(READ_DELAYS_MS[i]);
    try {
      return { marker: await db.readMarker(key) };
    } catch (e) {
      if (isMarkerTableMissing(e)) {
        // I3: missing marker table is "no marker" ONLY for pre-018 baselines.
        return batch.markerTableExpected
          ? { identityError: true }
          : { marker: null, tableMissing: true };
      }
      lastErr = e; // read failure: retry the read, never guess "no marker"
    }
  }
  return { readFailed: true, error: lastErr };
}

function markerMatches(marker, batch) {
  return (
    marker &&
    marker.job_key === (batch.job_key || jobKey(batch.manifest_id, batch.batch_id)) &&
    marker.payload_hash === batch.payload_hash &&
    marker.unit_count === batch.unit_count
  );
}

export async function executeBatch(db, batch, sleep = async () => {}) {
  const key = jobKey(batch.manifest_id, batch.batch_id);

  const pre = await readMarkerWithRetry(db, key, batch, sleep);
  if (pre.identityError) return { outcome: 'IDENTITY_ERROR', stage: 'PRE_READ' };
  if (pre.readFailed) return { outcome: 'UNKNOWN', stage: 'PRE_READ', error: String(pre.error) };
  if (pre.marker) {
    return markerMatches(pre.marker, batch)
      ? { outcome: 'ALREADY_COMMITTED' }
      : { outcome: 'MARKER_MISMATCH', stage: 'PRE_READ' };
  }

  let execErr = null;
  try {
    await db.executeBatch(batch);
  } catch (e) {
    execErr = e;
  }

  // Readback in BOTH cases: success must be proven by the marker (P1),
  // and after an error the marker is the only authority on commit state.
  const post = await readMarkerWithRetry(db, key, batch, sleep);
  if (post.identityError) return { outcome: 'IDENTITY_ERROR', stage: 'POST_READ' };
  if (post.readFailed) return { outcome: 'UNKNOWN', stage: 'POST_READ', error: String(post.error) };
  if (post.marker) {
    return markerMatches(post.marker, batch)
      ? { outcome: 'COMMITTED', ...(execErr ? { note: 'landed despite error' } : {}) }
      : { outcome: 'MARKER_MISMATCH', stage: 'POST_READ' };
  }
  if (!execErr) {
    // executeBatch claimed success but no marker exists: do not trust it.
    return { outcome: 'UNKNOWN', stage: 'POST_READ', error: 'SUCCESS_WITHOUT_MARKER' };
  }

  const cls = classifyError(execErr);
  if (cls === 'DETERMINISTIC') return { outcome: 'DATA_ERROR', error: String(execErr.message || execErr) };
  if (cls === 'TRANSIENT_KNOWN') return { outcome: 'TRANSIENT', error: String(execErr.message || execErr) };
  return { outcome: 'UNKNOWN', stage: 'CLASSIFY', error: String(execErr.message || execErr) };
}
