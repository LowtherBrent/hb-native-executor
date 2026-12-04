// G2 + 022do W6: startup self-check, fail closed — over the FULL key set.
// The v0.3 check only looked at a fixed name list, so an EXTRA binding was
// invisible to it. Now the caller passes Object.keys(env) — every key the
// runtime actually has — and each one must be on the whitelist (bindings,
// secrets, vars). Required entries must be present. Any surprise -> refuse.
// (The old `actualTargetDatabaseId` self-comparison was deleted: comparing a
// config value to itself proved nothing. Target identity is proven by the
// I1 identity-row check, not here.)

export const EXPECTED_BINDINGS = {
  staging: {
    required: ['JOB_DB', 'TARGET_DB', 'INBOX', 'ARCHIVE', 'EXECUTOR_WORKFLOW'],
    optional: ['FAULT_INJECT'],
    forbidden: ['PROD_TARGET_DB'],
  },
  production: {
    required: ['JOB_DB', 'TARGET_DB', 'INBOX', 'ARCHIVE', 'EXECUTOR_WORKFLOW'],
    optional: [],
    forbidden: ['FAULT_INJECT'],
  },
};

export const EXPECTED_SECRETS = {
  staging: { required: ['APPROVED_MANIFEST_SHA256'], optional: ['CF_WORKFLOWS_READ_TOKEN'] },
  production: { required: ['APPROVED_MANIFEST_SHA256'], optional: ['CF_WORKFLOWS_READ_TOKEN'] },
};

export const EXPECTED_VARS = {
  staging: { required: ['DEPLOYMENT_JSON'], optional: ['FAULT_INJECT'] },
  production: { required: ['DEPLOYMENT_JSON'], optional: [] },
};

export function bindingFingerprint(names) {
  return [...names].sort().join(',');
}

function sectionCheck(kind, spec, present) {
  const allowed = new Set([...spec.required, ...spec.optional]);
  for (const name of present) {
    if ((spec.forbidden || []).includes(name)) return { ok: false, reason: `FORBIDDEN_${kind}:${name}` };
    if (!allowed.has(name)) return { ok: false, reason: `UNREGISTERED_${kind}:${name}` };
  }
  for (const name of spec.required) {
    if (!present.includes(name)) return { ok: false, reason: `MISSING_${kind}:${name}` };
  }
  return { ok: true };
}

// Full-environment check. allKeys = Object.keys(env) from the runtime.
export function checkEnvironment(environment, allKeys, registered) {
  const b = EXPECTED_BINDINGS[environment];
  const s = EXPECTED_SECRETS[environment];
  const v = EXPECTED_VARS[environment];
  if (!b || !s || !v) return { ok: false, reason: 'UNKNOWN_ENV' };
  const known = new Set([
    ...b.required, ...b.optional, ...(b.forbidden || []),
    ...s.required, ...s.optional,
    ...v.required, ...v.optional,
  ]);
  for (const key of allKeys) {
    if (!known.has(key)) return { ok: false, reason: `UNREGISTERED_KEY:${key}` };
  }
  const bindings = allKeys.filter((k) => [...b.required, ...b.optional, ...(b.forbidden || [])].includes(k));
  const secrets = allKeys.filter((k) => [...s.required, ...s.optional].includes(k));
  const vars = allKeys.filter((k) => [...v.required, ...v.optional].includes(k));
  for (const [kind, spec, present] of [['BINDING', b, bindings], ['SECRET', s, secrets], ['VAR', v, vars]]) {
    const r = sectionCheck(kind, spec, present);
    if (!r.ok) return r;
  }
  if (registered && registered.fingerprint) {
    if (bindingFingerprint(bindings) !== registered.fingerprint) {
      return { ok: false, reason: 'FINGERPRINT_MISMATCH' };
    }
  }
  return { ok: true };
}

// Backwards-compatible subset check used by unit tests for bindings only.
export function checkBindings(environment, presentNames, registered, presentSecrets = [], presentVars = []) {
  const all = [...presentNames, ...presentSecrets, ...presentVars];
  return checkEnvironment(environment, all, registered);
}
