// Poller logic (design v2 §6/§4; V3 = option A; 022do/ChatGPT hardening).
//
//  - Candidates: manifests whose job has no terminal state (V3 option A).
//  - >1 candidate -> HARD STOP (MULTI_MANIFEST); pick none.
//  - Anchor (Q1): the Poller ITSELF hashes the raw manifest bytes it read
//    from R2 and compares against APPROVED_MANIFEST_SHA256 (Worker Secret,
//    set by Brent via the console — an independent channel). A caller-supplied
//    "sha256" field is never trusted (ChatGPT P0).
//  - Atomic claim (ChatGPT P0): after validation + anchor match, the Poller
//    claims the job via the Job Table store (INSERT OR IGNORE semantics).
//    Only the single claim winner proceeds; concurrent Pollers lose safely.
//  - Instance id deterministic: job-<manifest_id> (duplicate defence layer 3).

import { validateManifest } from './manifest.mjs';
import { TERMINAL_STATES } from './jobstate.mjs';

export { TERMINAL_STATES };

export async function pollOnce(deps) {
  // deps: { listInbox(): Promise<[{key, rawBytes, manifest}]>,
  //         sha256(text): Promise<string>,
  //         jobStore: { claim(id), get(id), transition(id, state) },
  //         approvedAnchorSha256: string|null,
  //         createInstance(id, params): Promise<'created'|'exists'> }
  const entries = await deps.listInbox();
  const candidates = [];
  for (const e of entries) {
    const job = await deps.jobStore.get(e.manifest.manifest_id);
    if (job && TERMINAL_STATES.includes(job.state)) continue;
    if (job && job.state === 'RUNNING') continue;
    candidates.push(e);
  }
  if (candidates.length === 0) return { action: 'NONE' };
  if (candidates.length > 1) {
    return { action: 'HARD_STOP', reason: 'MULTI_MANIFEST', count: candidates.length };
  }

  const entry = candidates[0];
  const m = entry.manifest;

  const v = validateManifest(m);
  if (!v.ok) return { action: 'REJECT', reason: 'MANIFEST_INVALID', errs: v.errs };

  if (!deps.approvedAnchorSha256) return { action: 'WAIT', reason: 'NO_ANCHOR' };
  const actualSha = await deps.sha256(entry.rawBytes);
  if (actualSha !== deps.approvedAnchorSha256) {
    return { action: 'REJECT', reason: 'ANCHOR_MISMATCH' }; // anchor state unchanged (§4)
  }

  // Atomic claim: exactly one concurrent Poller wins.
  const won = await deps.jobStore.claim(m.manifest_id);
  if (!won) {
    const job = await deps.jobStore.get(m.manifest_id);
    return { action: 'SKIP', reason: 'CLAIMED_BY_OTHER', state: job ? job.state : null };
  }
  // We hold the claim at DISCOVERED; advance to ACCEPTED.
  for (const next of ['VALIDATED', 'ACCEPTED']) {
    const t = await deps.jobStore.transition(m.manifest_id, next);
    if (!t.ok) return { action: 'HARD_STOP', reason: 'JOB_STATE', detail: t };
  }

  const instanceId = `job-${m.manifest_id}`;
  const created = await deps.createInstance(instanceId, { manifest_id: m.manifest_id });
  return { action: created === 'created' ? 'STARTED' : 'ALREADY_RUNNING', instanceId };
}
