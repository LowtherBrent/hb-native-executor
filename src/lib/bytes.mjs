// UTF-8 byte length without Node's Buffer (022do W2: the Workers runtime
// has no Buffer unless nodejs_compat is enabled — do not rely on it).
const encoder = new TextEncoder();
export function utf8ByteLength(s) {
  return encoder.encode(String(s)).length;
}
