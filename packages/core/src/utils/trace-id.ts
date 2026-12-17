const HEX = '0123456789abcdef';

function randomHex(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let result = '';
  for (let i = 0; i < bytes.length; i++) {
    result += HEX[bytes[i] >> 4] + HEX[bytes[i] & 0x0f];
  }
  return result;
}

/** Generate a W3C-compatible 32-hex-char trace ID (never all zeros). */
export function generateTraceId(): string {
  let id = randomHex(16);
  while (/^0+$/.test(id)) id = randomHex(16);
  return id;
}

/** Generate a W3C-compatible 16-hex-char span ID (never all zeros). */
export function generateSpanId(): string {
  let id = randomHex(8);
  while (/^0+$/.test(id)) id = randomHex(8);
  return id;
}
