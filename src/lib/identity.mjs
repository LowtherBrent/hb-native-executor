// Target identity three-way check (022do I1). A config constant alone proves
// nothing: the SAME wrong value in config and manifest would self-agree.
// Every target DB carries a read-only identity row (created with the DB,
// never written by the executor):
//   db_identity(name TEXT, environment TEXT)  -- exactly one row
// At executor start, three sources must agree:
//   1. deployment constant (frozen at S3', fingerprinted with bindings)
//   2. the identity row read from the actual TARGET_DB binding
//   3. the manifest's declaration (target_database_id + environment)
// Any disagreement -> IDENTITY_ERROR, zero writes.

export async function checkTargetIdentity({ deployment, readIdentityRow, manifest }) {
  // deployment: { targetDatabaseId, environment, identityName }
  let row;
  try {
    row = await readIdentityRow();
  } catch (e) {
    return { ok: false, reason: 'IDENTITY_READ_FAILED', error: String(e && e.message || e) };
  }
  if (!row || !row.name || !row.environment) {
    return { ok: false, reason: 'IDENTITY_ROW_MISSING' };
  }
  if (row.name !== deployment.identityName) {
    return { ok: false, reason: 'IDENTITY_NAME_MISMATCH', detail: { row: row.name, deployment: deployment.identityName } };
  }
  if (row.environment !== deployment.environment) {
    return { ok: false, reason: 'IDENTITY_ENV_MISMATCH', detail: { row: row.environment, deployment: deployment.environment } };
  }
  if (manifest) {
    if (manifest.target_database_id !== deployment.targetDatabaseId) {
      return { ok: false, reason: 'MANIFEST_TARGET_MISMATCH' };
    }
    if (manifest.environment !== deployment.environment) {
      return { ok: false, reason: 'MANIFEST_ENV_MISMATCH' };
    }
  }
  return { ok: true, identity: row };
}
