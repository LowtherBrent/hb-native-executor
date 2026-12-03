// Manifest validation — design v2 §7.2 FROZEN schema (v1). Field names are
// exactly the design's; any change requires a design version bump + re-audit
// (022do B3). Strict: missing field, wrong type, unknown field, batch count
// != approved_batch_count, or sum(unit_count) != total_units -> reject all.

export const MANIFEST_FIELDS = [
  'schema_version', 'manifest_id', 'environment', 'target_database_id',
  'executor_version', 'migration_baseline', 'created_at', 'created_by',
  'approval_reference', 'approved_batch_count', 'total_units', 'batches',
];

export const BATCH_FIELDS = [
  'batch_id', 'file', 'sha256', 'payload_hash', 'unit_count', 'operation_type',
];

const SHA256_RE = /^[0-9a-f]{64}$/;
const isStr = (v) => typeof v === 'string' && v.length > 0;
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

export function validateManifest(m) {
  const errs = [];
  if (typeof m !== 'object' || m === null) return { ok: false, errs: ['NOT_OBJECT'] };
  for (const k of Object.keys(m)) if (!MANIFEST_FIELDS.includes(k)) errs.push(`UNKNOWN_FIELD:${k}`);
  for (const k of MANIFEST_FIELDS) if (!(k in m)) errs.push(`MISSING_FIELD:${k}`);
  if (errs.length) return { ok: false, errs };

  if (m.schema_version !== 1) errs.push('SCHEMA_VERSION');
  if (!isStr(m.manifest_id)) errs.push('MANIFEST_ID');
  if (!['staging', 'production'].includes(m.environment)) errs.push('ENVIRONMENT');
  if (!isStr(m.target_database_id)) errs.push('TARGET_DATABASE_ID');
  if (!isStr(m.executor_version)) errs.push('EXECUTOR_VERSION');
  if (!isStr(m.migration_baseline)) errs.push('MIGRATION_BASELINE');
  if (!isStr(m.created_at)) errs.push('CREATED_AT');
  if (!isStr(m.created_by)) errs.push('CREATED_BY');
  if (!isStr(m.approval_reference)) errs.push('APPROVAL_REFERENCE');
  if (!isNonNegInt(m.approved_batch_count) || m.approved_batch_count === 0) errs.push('APPROVED_BATCH_COUNT');
  if (!isNonNegInt(m.total_units)) errs.push('TOTAL_UNITS');
  if (!Array.isArray(m.batches) || m.batches.length === 0) { errs.push('BATCHES_EMPTY'); return { ok: false, errs }; }

  if (m.batches.length !== m.approved_batch_count) errs.push('BATCH_COUNT_MISMATCH');

  const seen = new Set();
  let unitSum = 0;
  m.batches.forEach((b, i) => {
    if (typeof b !== 'object' || b === null) { errs.push(`BATCH${i}_NOT_OBJECT`); return; }
    for (const k of Object.keys(b)) if (!BATCH_FIELDS.includes(k)) errs.push(`BATCH${i}_UNKNOWN_FIELD:${k}`);
    for (const k of BATCH_FIELDS) if (!(k in b)) errs.push(`BATCH${i}_MISSING_FIELD:${k}`);
    if (!isStr(b.batch_id)) errs.push(`BATCH${i}_BATCH_ID`);
    if (!isStr(b.file)) errs.push(`BATCH${i}_FILE`);
    if (!SHA256_RE.test(b.sha256 || '')) errs.push(`BATCH${i}_BAD_SHA256`);
    if (!SHA256_RE.test(b.payload_hash || '')) errs.push(`BATCH${i}_BAD_PAYLOAD_HASH`);
    if (!isNonNegInt(b.unit_count)) errs.push(`BATCH${i}_UNIT_COUNT`); else unitSum += b.unit_count;
    if (!isStr(b.operation_type)) errs.push(`BATCH${i}_OPERATION_TYPE`);
    if (seen.has(b.batch_id)) errs.push(`BATCH${i}_DUP_BATCH_ID`);
    seen.add(b.batch_id);
  });
  if (unitSum !== m.total_units) errs.push('TOTAL_UNITS_MISMATCH');
  return { ok: errs.length === 0, errs };
}

// Marker / job identity (022do B2): always the composite job_key, never the
// bare manifest_id (two manifests may reuse a batch_id safely).
export function jobKey(manifestId, batchId) {
  return `${manifestId}::${batchId}`;
}
