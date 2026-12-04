// Exporter archive step (design v2 §5, N2). Fixed archive path, idempotent:
// same content -> already archived; different content -> ARCHIVE_CONFLICT,
// never overwrite. This module ONLY archives + verifies the file; the caller
// (exporter-rest.mjs) moves the Job Table to AUDIT_COMPLETE afterwards, so
// `audit_complete` is set only when BOTH the file is verified AND the job
// state is registered (design §5).

export async function archiveExecutionRecord(deps, { manifestId, record }) {
  // deps: { readArchive(key), writeArchive(key, body), sha256(text) }
  const key = `archive/${manifestId}/execution-record.json`;
  const body = JSON.stringify(record);
  const hash = await deps.sha256(body);
  const existing = await deps.readArchive(key);
  if (existing) {
    if (existing.sha256 !== hash) return { outcome: 'ARCHIVE_CONFLICT', key };
    return { outcome: 'ARCHIVED', key, sha256: hash, already: true };
  }
  await deps.writeArchive(key, body);
  const verify = await deps.readArchive(key);
  if (!verify || verify.sha256 !== hash) return { outcome: 'ARCHIVE_VERIFY_FAILED', key };
  return { outcome: 'ARCHIVED', key, sha256: hash };
}

// Record completeness gate (G3): refuse to archive an incomplete record.
export function buildExecutionRecord(parts) {
  const required = ['workflow_id', 'version_id', 'instance_id', 'manifest_id',
    'status', 'steps', 'deployed_code_sha', 'db_verification'];
  for (const k of required) {
    if (!(k in parts)) throw new Error(`RECORD_MISSING:${k}`);
  }
  return { ...parts, exported_at: new Date().toISOString() };
}
