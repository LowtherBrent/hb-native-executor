// Runtime body (022do: entry logic lives in lib so it is testable end-to-end
// with mocked bindings; src/worker.mjs is only the thin Workers wrapper).
//
// Contracts fixed here (022do W1/W3/W4/W6):
//  - Workflow payload = { manifest_id } ONLY. The Workflow reads the manifest
//    itself from R2 and takes deployment from env.DEPLOYMENT_JSON.
//  - Step halts: TRANSIENT -> StepHalt{retryable:true} (the wrapper maps it to
//    a plain Error so the platform retry policy applies); every other halt ->
//    StepHalt{retryable:false} (wrapper maps to NonRetryableError). An
//    unexpected exception inside a step leaves the job RUNNING; the Exporter
//    sweep later reports the errored instance and marks the job UNKNOWN (W4).
//  - scheduled(): full-key startup check (W6) -> Poller sweep -> Exporter
//    sweep (skipped when no exporter token: manual mode B).

import { checkEnvironment } from './bindings.mjs';
import { createD1JobStore, JOB_TABLE_SQL } from './job-store.mjs';
import { pollOnce } from './poller.mjs';
import { step0Verify, stepBatch } from './workflow-executor.mjs';
import { exportJob } from './exporter-rest.mjs';
import { PARAMS } from './params.mjs';

export class StepHalt extends Error {
  constructor(message, retryable) {
    super(message);
    this.retryable = !!retryable;
  }
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseDeployment(env) {
  return JSON.parse(env.DEPLOYMENT_JSON);
}

export function startupCheck(env) {
  const deployment = parseDeployment(env);
  const chk = checkEnvironment(deployment.environment, Object.keys(env), {
    fingerprint: deployment.bindingFingerprint,
  });
  if (!chk.ok) throw new Error(`STARTUP_FAIL_CLOSED:${chk.reason}`);
  return deployment;
}

function targetDbAdapter(env) {
  return {
    async readMarker(key) {
      return env.TARGET_DB.prepare(
        'SELECT job_key, payload_hash, unit_count FROM _job_commits WHERE job_key = ?1',
      ).bind(key).first();
    },
    async executeBatch(batch) {
      const stmts = batch.statements.map((s) =>
        typeof s === 'string'
          ? env.TARGET_DB.prepare(s)
          : env.TARGET_DB.prepare(s.sql).bind(...(s.params || [])));
      stmts.push(env.TARGET_DB.prepare(
        'INSERT INTO _job_commits (job_key, manifest_id, batch_id, payload_hash, unit_count) VALUES (?1, ?2, ?3, ?4, ?5)',
      ).bind(batch.job_key, batch.manifest_id, batch.batch_id, batch.payload_hash, batch.unit_count));
      await env.TARGET_DB.batch(stmts);
    },
  };
}

function executorDeps(env, deployment, jobStore) {
  return {
    sha256: sha256Hex,
    approvedAnchorSha256: env.APPROVED_MANIFEST_SHA256,
    deployment,
    envKeys: Object.keys(env),
    readIdentityRow: async () =>
      env.TARGET_DB.prepare('SELECT name, environment FROM db_identity').first(),
    targetDb: targetDbAdapter(env),
    jobStore,
  };
}

// step: { do(name, config, fn) } — injected; the Workers wrapper converts
// StepHalt into NonRetryableError / plain Error as appropriate.
export async function runWorkflowJob(env, step, payload) {
  const deployment = parseDeployment(env);
  const jobStore = createD1JobStore(env.JOB_DB);
  const deps = executorDeps(env, deployment, jobStore);
  const manifestId = payload.manifest_id;

  // X1 (022dq): step results are the ONLY state that survives a Workflow
  // sleep/replay — completed steps are not re-executed, so nothing may be
  // carried in closure variables assigned inside a step callback. Step 0
  // RETURNS the manifest raw bytes; everything after uses that return value
  // and re-parses. (The parsed manifest is derived state, rebuilt on every
  // resume from the persisted step result.)
  const manifestRawBytes = await step.do('step-0-load-and-verify', async () => {
    // W6: step 0 also runs the full-environment self-check.
    startupCheck(env);
    const obj = await env.INBOX.get(`inbox/${manifestId}/manifest.json`);
    if (!obj) throw new StepHalt('MANIFEST_NOT_FOUND', false);
    const raw = await obj.text();
    const parsed = JSON.parse(raw);
    const s0 = await step0Verify(deps, { manifest: parsed, manifestRawBytes: raw });
    if (!s0.ok) {
      await jobStore.transition(manifestId, 'FAILED');
      throw new StepHalt(`STEP0:${s0.reason}`, false);
    }
    await jobStore.transition(manifestId, 'RUNNING');
    return raw;
  });
  const manifest = JSON.parse(manifestRawBytes);

  for (const b of manifest.batches) {
    await step.do(`batch-${b.batch_id}`, {
      retries: { limit: PARAMS.STEP_RETRY_LIMIT, delay: PARAMS.STEP_RETRY_DELAY_SECONDS * 1000, backoff: 'exponential' },
      timeout: PARAMS.STEP_TIMEOUT_SECONDS * 1000,
    }, async () => {
      const obj = await env.INBOX.get(`inbox/${manifestId}/${b.file}`);
      if (!obj) throw new StepHalt('BATCH_FILE_NOT_FOUND', false);
      const fileText = await obj.text();
      const payloadObj = { ...JSON.parse(fileText), bytes: fileText };
      const r = await stepBatch(deps, manifest, b, payloadObj);
      if (r.outcome === 'TRANSIENT') throw new StepHalt('TRANSIENT_STEP_RETRY', true);
      if (r.outcome !== 'COMMITTED' && r.outcome !== 'ALREADY_COMMITTED') {
        await jobStore.transition(manifestId, r.outcome === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED');
        throw new StepHalt(`BATCH_HALT:${r.outcome}`, false);
      }
      return r.outcome;
    });
  }

  await step.do('complete', async () => {
    await jobStore.transition(manifestId, 'COMPLETED');
  });
}

export async function runScheduled(env, injected = {}) {
  const deployment = startupCheck(env); // throws -> fail closed, zero writes
  const jobStore = createD1JobStore(env.JOB_DB);
  await env.JOB_DB.prepare(JOB_TABLE_SQL.create).run();

  const pollResult = await pollOnce({
    listInbox: async () => {
      const listed = await env.INBOX.list({ prefix: 'inbox/' });
      const out = [];
      for (const o of listed.objects) {
        if (!o.key.endsWith('manifest.json')) continue;
        const obj = await env.INBOX.get(o.key);
        const rawBytes = await obj.text();
        out.push({ key: o.key, rawBytes, manifest: JSON.parse(rawBytes) });
      }
      return out;
    },
    sha256: sha256Hex,
    jobStore,
    approvedAnchorSha256: env.APPROVED_MANIFEST_SHA256,
    createInstance: async (id, params) => {
      try {
        await env.EXECUTOR_WORKFLOW.create({ id, params });
        return 'created';
      } catch (e) {
        if (/already exists/i.test(String(e && e.message))) return 'exists';
        throw e;
      }
    },
  });

  // Exporter sweep (mode A' only; no token -> manual mode B, skip silently).
  const exports = [];
  if (env.CF_WORKFLOWS_READ_TOKEN) {
    const fetchFn = injected.fetchFn || ((...a) => fetch(...a));
    for (const job of await jobStore.listOpen()) {
      if (!['COMPLETED', 'FAILED', 'UNKNOWN', 'RUNNING', 'ACCEPTED'].includes(job.state)) continue;
      const r = await exportJob({
        fetchFn,
        accountId: deployment.accountId,
        workflowName: deployment.workflowName,
        token: env.CF_WORKFLOWS_READ_TOKEN,
        jobStore,
        readArchive: async (key) => {
          const o = await env.ARCHIVE.get(key);
          if (!o) return null;
          const body = await o.text();
          return { body, sha256: await sha256Hex(body) };
        },
        writeArchive: async (key, body) => { await env.ARCHIVE.put(key, body); },
        sha256: sha256Hex,
        deployedCodeSha: deployment.deployedCodeSha,
        dbVerification: { ok: true, note: 'full verification runs in the S4/S5 harness' },
      }, { manifestId: job.manifest_id, instanceId: `job-${job.manifest_id}` });
      exports.push({ manifest_id: job.manifest_id, ...r });
    }
  }
  return { pollResult, exports };
}
