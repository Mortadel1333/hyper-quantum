// Local demo: a quantum attacker who has broken every ECDSA key still cannot move the funds.
//   npm run demo   (needs Foundry's anvil)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseError, ContractFunctionRevertedError, getAddress, createPublicClient, createWalletClient, defineChain, formatEther, http, keccak256, parseEther, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { publicKey, sign } from './lamport.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { abi, bytecode } = JSON.parse(fs.readFileSync(path.join(here, 'QuantumVault.json')));
const PORT = 8561;
// anvil's well-known dev keys: local chain only
const deployerKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const relayerKey = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ZERO = '0x0000000000000000000000000000000000000000';
const c = { g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, b: (s) => `\x1b[36m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m`, w: (s) => `\x1b[1m${s}\x1b[0m` };

const anvil = spawn(process.platform === 'win32' ? 'anvil.exe' : 'anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
anvil.on('error', () => { console.error('anvil not found. Install Foundry: https://getfoundry.sh'); process.exit(1); });
await new Promise((r) => setTimeout(r, 1500));

const chain = defineChain({ id: 31337, name: 'local', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [`http://127.0.0.1:${PORT}`] } } });
const pub = createPublicClient({ chain, transport: http() });
const wallet = (k) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http() });
const deployer = wallet(deployerKey), attacker = wallet(deployerKey), relayer = wallet(relayerKey);
const alice = getAddress('0x00000000000000000000000000000000000a11ce'), mallory = getAddress('0x000000000000000000000000000000000000bad1');

let code = 1;
try {
  console.log(c.w('\nQuantum Vault demo') + c.d('  · local chain · nothing here touches real funds\n'));
  const seed = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await deployer.deployContract({ abi, bytecode, args: [publicKey(seed, 0)] });
  const vault = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  await pub.waitForTransactionReceipt({ hash: await deployer.sendTransaction({ to: vault, value: parseEther('10') }) });
  const bal = async (a) => formatEther(await pub.getBalance({ address: a }));
  console.log(`${c.b('vault')}    ${vault}   ${await bal(vault)} HYPE`);
  console.log(`${c.b('key')}      Lamport one-time key #0 on keccak256, only its hash is on-chain\n`);

  const tryWithdraw = async (w, label, args) => {
    try {
      const { request } = await pub.simulateContract({ account: w.account, address: vault, abi, functionName: 'withdraw', args });
      await pub.waitForTransactionReceipt({ hash: await w.writeContract(request) });
      console.log(`${c.g('✓ moved   ')}  ${label}`);
      return 'ok';
    } catch (e) {
      const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const why = r?.data?.errorName ?? 'reverted';
      console.log(`${c.r('✕ refused ')}  ${label}  → ${c.r(why)}`);
      return why;
    }
  };
  const expect = (got, want) => { if (got !== want) throw new Error(`expected ${want}, got ${got}`); };
  const next = publicKey(seed, 1);
  const empty = Array(256).fill(keccak256('0x00'));

  console.log(c.d('An attacker with a quantum computer has recovered the deployer\'s ECDSA private key.'));
  expect(await tryWithdraw(attacker, 'deployer\'s own wallet asks for 10 HYPE, no Lamport signature', [ZERO, mallory, parseEther('10'), next, empty, empty]), 'BadSignature');
  const fake = Array.from({ length: 256 }, (_, i) => keccak256(toHex(i + 1, { size: 32 })));
  expect(await tryWithdraw(attacker, 'forged signature from random secrets', [ZERO, mallory, parseEther('10'), next, fake, fake]), 'BadSignature');

  console.log(c.d('\nThe owner signs with the Lamport seed. Any wallet can relay it.'));
  const d = await pub.readContract({ address: vault, abi, functionName: 'withdrawDigest', args: [ZERO, alice, parseEther('2'), next] });
  const { revealed, complement } = sign(seed, 0, d);
  expect(await tryWithdraw(relayer, 'withdraw 2 HYPE to alice, signed with key #0 (any relayer)', [ZERO, alice, parseEther('2'), next, revealed, complement]), 'ok');
  console.log(c.d(`            key rotated: vault now expects key #1. Signature size ${(512 * 32 / 1024).toFixed(0)} KB, verified with keccak256 only.`));

  console.log(c.d('\nThe signature is public now. Can anyone reuse it?'));
  expect(await tryWithdraw(attacker, 'replay the same signature', [ZERO, alice, parseEther('2'), next, revealed, complement]), 'BadSignature');
  expect(await tryWithdraw(attacker, 'same signature, recipient switched to mallory', [ZERO, mallory, parseEther('2'), next, revealed, complement]), 'BadSignature');
  expect(await tryWithdraw(attacker, 'same signature, amount raised to 8 HYPE', [ZERO, alice, parseEther('8'), next, revealed, complement]), 'BadSignature');

  console.log(`\n${c.b('balances')}  vault ${await bal(vault)} HYPE · alice ${await bal(alice)} HYPE · mallory ${await bal(mallory)} HYPE`);
  if (await bal(mallory) !== '0' || await bal(alice) !== '2') throw new Error('balances are wrong');
  console.log(c.g('\n1 signed withdrawal moved funds. 5 attempts without a valid post-quantum signature: all refused.\n'));
  code = 0;
} catch (e) {
  console.error(c.r('\ndemo failed: ') + (e.shortMessage || e.message));
} finally {
  anvil.kill(); setTimeout(() => process.exit(code), 300);
}
