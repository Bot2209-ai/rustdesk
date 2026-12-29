// Time-based one-time codes (RFC 6238, 6 digits, 30 seconds), as used by
// Google Authenticator and similar apps.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newSecret() {
  return [...randomBytes(32)].map((b) => ALPHABET[b & 31]).join('');
}

function decode(secret) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of secret) {
    value = (value << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export function codeAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', decode(secret)).update(msg).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

// Returns the matching time step, or 0. A code can't be used twice: pass the
// last accepted step.
export function verify(secret, code, lastStep = 0, at = Date.now()) {
  if (!/^\d{6}$/.test(code)) return 0;
  const step = Math.floor(at / 30000);
  for (const s of [step, step - 1, step + 1]) {
    if (s > lastStep && timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(code))) return s;
  }
  return 0;
}
