// Lamport one-time signatures over keccak256, matching QuantumVault.sol and the tests.
//   secret  s[i][b] = keccak256(abi.encode(seed, index, i, b))
//   public  p[i][b] = keccak256(s[i][b])
//   key          = keccak256(p[0][0] ‖ p[0][1] ‖ … ‖ p[255][1])
// One seed gives an endless chain of one-time keys (index 0, 1, 2…). Only the seed is secret.
import { concat, encodeAbiParameters, keccak256 } from 'viem';

const T = [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }];

export const secret = (seed, index, i, b) => keccak256(encodeAbiParameters(T, [seed, BigInt(index), BigInt(i), BigInt(b)]));
const pub = (s) => keccak256(s);

export function publicKey(seed, index) {
  const parts = [];
  for (let i = 0; i < 256; i++) for (let b = 0; b < 2; b++) parts.push(pub(secret(seed, index, i, b)));
  return keccak256(concat(parts));
}

export function sign(seed, index, digest) {
  const d = BigInt(digest), revealed = [], complement = [];
  for (let i = 0; i < 256; i++) {
    const bit = Number((d >> BigInt(255 - i)) & 1n);
    revealed.push(secret(seed, index, i, bit));
    complement.push(pub(secret(seed, index, i, 1 - bit)));
  }
  return { revealed, complement };
}

/** Off-chain check, same rule as the contract. */
export function recover(digest, revealed, complement) {
  const d = BigInt(digest), parts = [];
  for (let i = 0; i < 256; i++) {
    const bit = Number((d >> BigInt(255 - i)) & 1n), h = pub(revealed[i]);
    parts.push(...(bit === 0 ? [h, complement[i]] : [complement[i], h]));
  }
  return keccak256(concat(parts));
}
