// Exporter REST flow (ChatGPT P1: a real flow, not just archive helpers;
// 022do I2: errored instances are exported and closed too).
// Runs on the external Cron sweep: for every job not yet AUDIT_COMPLETE whose
// workflow instance is terminal (complete OR errored), fetch the instance
// record via the Workflows REST API (token = Worker Secret, Decision D1 A'),
// archive it (exporter.mjs, idempotent), then move the job to AUDIT_COMPLETE.
// An errored instance first moves its job RUNNING -> FAILED (I2), so the Job
// Table reflects the error even if nobody watched the run.

import { archiveExecutionRecord, buildExecutionRecord } from './exporter.mjs';

export function instanceUrl(accountId, workflowName, instanceId) {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/workflows/${workflowName}/instances/${instanceId}`;
}

export async function fetchInstance(fetchFn, { accountId, workflowName, instanceId, token }) {
  const res = await fetchFn(instanceUrl(accountId, workflowName, instanceId), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 403) return { ok: false, reason: 'TOKEN_FORBIDDEN' }; // D1: fall back to B, never widen
  if (!res.ok) return { ok: false, reason: `HTTP_${res.status}` };
  const body = await res.json();
  if (!body || !body.success || !body.result) return { ok: false, reason: 'BAD_RESPONSE' };
  return { ok: true, result: body.result };
}

const TERMINAL_INSTANCE = ['complete', 'errored', 'terminated'];

export async function exportJob(deps, { manifestId, instanceId }) {
  // deps: fetchFn, accountId, workflowName, token, jobStore,
  //       readArchive, writeArchive, sha256, deployedCodeSha, dbVerification
  const job = await deps.jobStore.get(manifestId);
  if (!job) return { outcome: 'NO_JOB' };
  if (job.state === 'AUDIT_COMPLETE' || job.state === 'CLOSED') return { outcome: 'ALREADY_CLOSED' };

  const f = await fetchInstance(deps.fetchFn, {
    accountId: deps.accountId, workflowName: deps.workflowName,
    instanceId, token: deps.token,
  });
  if (!f.ok) return { outcome: 'FETCH_FAILED', reason: f.reason };

  const status = f.result.status;
  if (!TERMINAL_INSTANCE.includes(status)) return { outcome: 'NOT_TERMINAL', status };

  // I2 + 022do W4: an errored instance means the run's true progress is NOT
  // known (it may have died mid-batch) — the job becomes UNKNOWN, never
  // FAILED. FAILED is reserved for outcomes proven not-committed by marker
  // readback. This applies whether the job was RUNNING or still ACCEPTED
  // (the scheduled sweep reports those too).
  if ((status === 'errored' || status === 'terminated') &&
      (job.state === 'RUNNING' || job.state === 'ACCEPTED')) {
    await deps.jobStore.transition(manifestId, 'UNKNOWN');
  }

  if (status === 'complete' && job.state !== 'COMPLETED') {
    return { outcome: 'STATE_ANOMALY', status, jobState: job.state };
  }
  const record = buildExecutionRecord({
    workflow_id: deps.workflowName,
    version_id: f.result.version_id || 'unknown',
    instance_id: instanceId,
    manifest_id: manifestId,
    status,
    steps: f.result.steps || [],
    deployed_code_sha: deps.deployedCodeSha,
    db_verification: deps.dbVerification,
  });
  const a = await archiveExecutionRecord(deps, { manifestId, record });
  if (a.outcome !== 'ARCHIVED') return a;
  const t = await deps.jobStore.transition(manifestId, 'AUDIT_COMPLETE');
  return t.ok ? { outcome: 'AUDIT_COMPLETE' } : { outcome: 'STATE_FAILED', detail: t };
}
