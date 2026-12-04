// Passphrase-encrypted seed files. Same format in the CLI and the web terminal:
// PBKDF2-SHA256 (600,000 rounds) derives an AES-256-GCM key; ct holds ciphertext followed by the 16-byte tag.
import crypto from 'node:crypto';

export const ITER = 600_000;
export const MIN_PASS = 12;

export function seal(seedHex, pass) {
  if (!pass || pass.length < MIN_PASS) throw new Error(`passphrase must be at least ${MIN_PASS} characters`);
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(pass, salt, ITER, 32, 'sha256');
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(Buffer.from(seedHex.slice(2), 'hex')), c.final(), c.getAuthTag()]);
  return { v: 1, kdf: 'pbkdf2-sha256', iter: ITER, salt: salt.toString('hex'), iv: iv.toString('hex'), ct: ct.toString('hex') };
}

export function open(box, pass) {
  const key = crypto.pbkdf2Sync(pass, Buffer.from(box.salt, 'hex'), box.iter, 32, 'sha256');
  const raw = Buffer.from(box.ct, 'hex');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'hex'));
  d.setAuthTag(raw.subarray(raw.length - 16));
  try {
    return '0x' + Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('hex');
  } catch {
    throw new Error('wrong passphrase');
  }
}
