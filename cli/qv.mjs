#!/usr/bin/env node
// Hyper Quantum CLI (owner side). Everything runs on your machine; the seed never leaves it, and it is stored
// encrypted with your passphrase.
//   node qv.mjs keygen                      create your Lamport seed (encrypted)
//   node qv.mjs encrypt                     encrypt an older plain seed file
//   node qv.mjs deploy                      deploy your HyperQuantumVault (QA_RPC = your chain's RPC)
//   node qv.mjs status                      balances, key index, agent, HyperCore rules, recovery
//   node qv.mjs policy <policy.json>        plug in a trading agent and its swap rules
//   node qv.mjs core <core.json>            set the agent's HyperCore rules (markets, size, price band, rate)
//   node qv.mjs send-to-core <amount> --token <address>   move capital to the HyperCore account
//   node qv.mjs agent-off                   cut the agent off
//   node qv.mjs withdraw <to> <amount> [--token <address>]
//   node qv.mjs rotate                      retire the current key without moving funds
//   node qv.mjs backup-seed                 create a backup seed (keep it somewhere else, offline)
//   node qv.mjs recovery-prepare            name the backup key; it can take over in 24 hours
//   node qv.mjs recovery-cancel             cancel a prepared recovery (current key)
//   node qv.mjs recovery-activate           after 24 hours, switch the vault to the backup key (any wallet)
//   node qv.mjs adopt-backup                after activation, make the backup seed your seed
// Every command marked "signed" above uses your post-quantum key and retires it.
// Env: QA_RPC, QV_HOME (default ./.quantum), SENDER_KEY and QV_PASSPHRASE (optional, else asked, hidden).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, defineChain, isAddress, getAddress, formatEther, parseUnits, formatUnits, erc20Abi, toHex,
  BaseError, ContractFunctionRevertedError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { publicKey, sign, recover } from './lamport.mjs';
import { seal, open, MIN_PASS } from './seedbox.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.QV_HOME || path.join(here, '.quantum');
const STATE = path.join(HOME, 'state.json');
const BACKUP = path.join(HOME, 'backup.json');
const RPC = process.env.QA_RPC || process.env.ELYSIUM_RPC || 'https://rpc.elysium.kinetiq.xyz'; // set QA_RPC for any EVM chain
const EXPLORER = process.env.EXPLORER || (process.env.QA_RPC ? '' : 'https://elysium.kinetiq.xyz/explorer');
const ART = JSON.parse(fs.readFileSync(path.join(here, 'HyperQuantumVault.json')));
const ABI = ART.abi;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let muted = false;
rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); else if (s !== '\r\n' && s !== '\n') rl.output.write('*'); };
const lines = rl[Symbol.asyncIterator]();
async function ask(q, hidden = false) {
  process.stdout.write(q); muted = hidden;
  const { value } = await lines.next(); muted = false;
  if (hidden) process.stdout.write('\n');
  return (value || '').trim();
}
const stop = (m) => { console.log('\nSTOP: ' + m); rl.close(); process.exit(1); };
const done = () => { rl.close(); process.exit(0); };

const load = (f = STATE) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : null);
// the decrypted seed lives in memory only; what is written to disk is the encrypted box
const save = (s, f = STATE) => { const { seed, ...disk } = s; fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(f, JSON.stringify(disk, null, 2), { mode: 0o600 }); };
async function newPass(what) {
  const p = process.env.QV_PASSPHRASE || (await ask(`Passphrase for ${what} (at least ${MIN_PASS} characters, hidden): `, true));
  if (p.length < MIN_PASS) stop(`the passphrase must be at least ${MIN_PASS} characters.`);
  if (!process.env.QV_PASSPHRASE && (await ask('Same passphrase again: ', true)) !== p) stop('the two passphrases differ.');
  return p;
}
async function unlock(s, what = 'your seed') {
  if (s.seed) return s;
  if (s.seedPlain) { s.seed = s.seedPlain; return s; }
  if (!s.seedEnc) stop('this state file has no seed.');
  const p = process.env.QV_PASSPHRASE || (await ask(`Passphrase for ${what} (hidden): `, true));
  try { s.seed = open(s.seedEnc, p); } catch { stop('wrong passphrase.'); }
  return s;
}

async function clients() {
  const probe = createPublicClient({ transport: http(RPC) });
  const id = await probe.getChainId().catch(() => 0);
  if (!id) stop(`no answer from ${RPC}`);
  const chain = defineChain({ id, name: id === 99901 ? 'Elysium' : `chain ${id}`, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  return { chain, pub: createPublicClient({ chain, transport: http(RPC) }) };
}
async function sender(chain) {
  const k = process.env.SENDER_KEY || (await ask('Gas wallet private key (any wallet with a little HYPE; hidden, not saved): ', true));
  const account = privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k);
  return createWalletClient({ account, chain, transport: http(RPC) });
}

/** Bring the local key index in line with the vault: a signed action may have landed since. */
async function sync(pub, s) {
  const onchain = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'pqKey' });
  if (onchain === publicKey(s.seed, s.index)) return onchain;
  if (onchain === publicKey(s.seed, s.index + 1)) {
    s.index += 1; s.pending = null; save(s);
    console.log(`  your last signed action landed: now on key #${s.index}`);
    return onchain;
  }
  stop('the vault key matches neither your current nor your next key. Wrong seed or wrong vault: do not sign anything.');
}

/** A one-time key signs exactly one message. Reuse the stored signature, never sign a second message. */
function signOnce(s, digest, action) {
  if (s.pending && s.pending.index === s.index && s.pending.digest !== digest) {
    stop(`key #${s.index} already signed another action (${s.pending.action}). Run that exact command again (same recipient, amount, token): the same signature is reused. Never sign a different one with this key.`);
  }
  s.pending = { index: s.index, digest, action }; save(s); // written before the signature exists anywhere else
  return sign(s.seed, s.index, digest);
}

async function submit(w, pub, s, functionName, args) {
  try {
    const { request } = await pub.simulateContract({ account: w.account, address: s.vault, abi: ABI, functionName, args });
    const hash = await w.writeContract(request);
    console.log(`  sent ${EXPLORER ? EXPLORER + '/tx/' : 'tx '}${hash}`);
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') stop('the transaction reverted. Run the same command again to retry the same signed action.');
    s.index += 1; s.pending = null; save(s);
    return rc;
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    stop(`${r?.data?.errorName || e.shortMessage || e.message}. Nothing was spent. Run the same command again to retry.`);
  }
}

const ZERO = '0x0000000000000000000000000000000000000000';
/** policy.json: { agent, router, pairs: [[tokenIn, tokenOut], ...], limits: [{ token, maxPerTrade, dailyCap }] } in token units. */
async function readPolicy(pub, file) {
  if (!file || !fs.existsSync(file)) stop('usage: node qv.mjs policy <policy.json> (see policy.example.json)');
  const j = JSON.parse(fs.readFileSync(file));
  for (const a of [j.agent, j.router]) if (!isAddress(a || '')) stop(`bad address in ${file}: ${a}`);
  const pairs = (j.pairs || []).map(([a, b]) => { if (!isAddress(a) || !isAddress(b)) stop('bad pair'); return { tokenIn: getAddress(a), tokenOut: getAddress(b) }; });
  const limits = [];
  for (const l of j.limits || []) {
    if (!isAddress(l.token || '')) stop('bad limit token');
    const d = await pub.readContract({ address: l.token, abi: erc20Abi, functionName: 'decimals' });
    limits.push({ token: getAddress(l.token), maxPerTrade: parseUnits(String(l.maxPerTrade), d), dailyCap: parseUnits(String(l.dailyCap), d), label: `${l.maxPerTrade}/trade, ${l.dailyCap}/day` });
  }
  return { agent: getAddress(j.agent), router: getAddress(j.router), pairs, limits };
}

const cmd = process.argv[2];

if (cmd === 'keygen') {
  if (load()) stop(`${STATE} already exists. Losing or overwriting a seed locks the vault forever.`);
  const seed = toHex(crypto.randomBytes(32));
  const pass = await newPass('your new seed');
  save({ seedEnc: seal(seed, pass), index: 0, vault: null, pending: null });
  console.log(`\nSeed created and encrypted in ${STATE}\n  first public key  ${publicKey(seed, 0)}\n`);
  console.log('Back up this file offline and remember the passphrase: you need both. Then run backup-seed and recovery-prepare, so a lost seed is not the end.');
  done();
}

const s = load();
if (!s) stop('no seed yet. Run: node qv.mjs keygen');
if (s.seed && !s.seedEnc) { s.seedPlain = s.seed; delete s.seed; }
if (s.seedPlain && cmd !== 'encrypt') console.log('Warning: your seed file is not encrypted. Run: node qv.mjs encrypt');

if (cmd === 'encrypt') {
  if (!s.seedPlain) stop('already encrypted.');
  const pass = await newPass('your seed');
  const { seedPlain, ...rest } = s;
  save({ ...rest, seedEnc: seal(seedPlain, pass) });
  console.log(`Encrypted ${STATE}. Delete any old plain copies of this file.`);
  done();
}

if (cmd === 'backup-seed') {
  if (load(BACKUP)) stop(`${BACKUP} already exists.`);
  const seed = toHex(crypto.randomBytes(32));
  const pass = await newPass('the backup seed (can differ from the main one)');
  const key0 = publicKey(seed, 0);
  save({ seedEnc: seal(seed, pass), index: 0, vault: s.vault, pending: null, key0 }, BACKUP);
  console.log(`\nBackup seed in ${BACKUP}\n  its key #0  ${key0}\nMove this file somewhere else (another USB key), away from state.json. Then run recovery-prepare.`);
  done();
}

if (cmd === 'deploy') {
  if (s.vault) stop(`a vault already exists for this seed: ${s.vault}`);
  const { chain, pub } = await clients();
  await unlock(s);
  const w = await sender(chain);
  const key = publicKey(s.seed, s.index);
  console.log(`\nDeploying HyperQuantumVault on ${chain.name} with key #${s.index} ${key}`);
  if ((await ask('Type DEPLOY to continue: ')) !== 'DEPLOY') stop('cancelled.');
  const hash = await w.deployContract({ abi: ABI, bytecode: ART.bytecode, args: [key] });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') stop('deployment reverted');
  s.vault = rc.contractAddress; save(s);
  console.log(`\nVault ${s.vault}${EXPLORER ? `\n  ${EXPLORER}/address/${s.vault}` : ''}\nSend HYPE or tokens to this address. They only leave with your post-quantum signature.`);
  done();
}

if (!s.vault) stop('no vault yet. Run: node qv.mjs deploy');
const { chain, pub } = await clients();

if (cmd === 'recovery-activate') {
  const [rk, at] = await Promise.all(['recoveryKey', 'recoveryAt'].map((f) => pub.readContract({ address: s.vault, abi: ABI, functionName: f })));
  if (BigInt(rk) === 0n) stop('no recovery is prepared on this vault.');
  if ((await pub.getBlock()).timestamp < at) stop(`not due yet: it can be activated after ${new Date(Number(at) * 1000).toISOString()}.`);
  const w = await sender(chain);
  const { request } = await pub.simulateContract({ account: w.account, address: s.vault, abi: ABI, functionName: 'activateRecovery' });
  const rc = await pub.waitForTransactionReceipt({ hash: await w.writeContract(request) });
  console.log(`  recovery active in block ${rc.blockNumber}. The vault now answers to the backup key. Run adopt-backup.`);
  done();
}

if (cmd === 'adopt-backup') {
  const b = load(BACKUP); if (!b) stop(`no ${BACKUP}. Copy your backup file there first.`);
  const onchain = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'pqKey' });
  if (onchain !== b.key0) stop('the vault is not on the backup key. Has the recovery been activated?');
  fs.renameSync(STATE, STATE + '.retired');
  save({ seedEnc: b.seedEnc, index: 0, vault: s.vault, pending: null });
  fs.unlinkSync(BACKUP);
  console.log(`The backup seed is now your seed (${STATE}). The old one is retired. Make a new backup-seed when you can.`);
  done();
}

await unlock(s);

if (cmd === 'status') {
  const key = await sync(pub, s);
  const [bal, nonce] = await Promise.all([pub.getBalance({ address: s.vault }), pub.readContract({ address: s.vault, abi: ABI, functionName: 'nonce' })]);
  console.log(`\nvault     ${s.vault}\nbalance   ${formatEther(bal)} HYPE\nkey       #${s.index} ${key} (matches your seed)\nactions   ${nonce}`);
  const [agent, router] = await Promise.all(['agent', 'router'].map((f) => pub.readContract({ address: s.vault, abi: ABI, functionName: f })));
  console.log(`agent     ${BigInt(agent) === 0n ? 'none (trading off)' : agent}${BigInt(router) ? `\nrouter    ${router}` : ''}`);
  const [core, maxUsd, rk, rat] = await Promise.all(['coreAccount', 'maxOrderUsd', 'recoveryKey', 'recoveryAt'].map((f) => pub.readContract({ address: s.vault, abi: ABI, functionName: f })));
  console.log(`hypercore ${BigInt(core) === 0n ? 'not set' : `${core}, max ${formatUnits(maxUsd, 6)} USD per order`}`);
  console.log(`recovery  ${BigInt(rk) === 0n ? 'none prepared (run backup-seed, then recovery-prepare)' : `backup key ${rk}, can activate after ${new Date(Number(rat) * 1000).toISOString()}`}`);
  if (s.pending) console.log(`pending   ${s.pending.action} (signed, not landed: run that same command again)`);
  done();
}

if (['withdraw', 'rotate', 'policy', 'agent-off', 'core', 'send-to-core', 'recovery-prepare', 'recovery-cancel'].includes(cmd)) {
  await sync(pub, s);
  let functionName, args, action, digest;
  const next = publicKey(s.seed, s.index + 1);
  if (cmd === 'withdraw') {
    const [to, amountIn] = process.argv.slice(3);
    const ti = process.argv.indexOf('--token'), token = ti > 0 ? process.argv[ti + 1] : '0x0000000000000000000000000000000000000000';
    if (!isAddress(to || '') || !amountIn) stop('usage: node qv.mjs withdraw <to> <amount> [--token <address>]');
    if (!isAddress(token)) stop('bad token address');
    const native = BigInt(token) === 0n;
    const decimals = native ? 18 : await pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' });
    const amount = parseUnits(amountIn, decimals);
    const have = native ? await pub.getBalance({ address: s.vault }) : await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [s.vault] });
    if (amount > have) stop(`the vault holds ${formatUnits(have, decimals)}, less than ${amountIn}.`);
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'withdrawDigest', args: [getAddress(token), getAddress(to), amount, next] });
    action = `withdraw ${amountIn} ${native ? 'HYPE' : token} to ${getAddress(to)}`;
    functionName = 'withdraw';
    console.log(`\n${action}\n  signed with key #${s.index}, next key #${s.index + 1}`);
    if ((await ask('Type SIGN to sign and send: ')) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    if (recover(digest, revealed, complement) !== publicKey(s.seed, s.index)) stop('local self-check failed, nothing sent.');
    args = [getAddress(token), getAddress(to), amount, next, revealed, complement];
  } else if (cmd === 'policy' || cmd === 'agent-off') {
    const policy = cmd === 'agent-off' ? { agent: ZERO, router: ZERO, pairs: [], limits: [] } : await readPolicy(pub, process.argv[3]);
    const onchain = { ...policy, limits: policy.limits.map(({ label, ...l }) => l) };
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'policyDigest', args: [onchain, next] });
    action = cmd === 'agent-off' ? 'cut the agent off' : `set agent ${policy.agent} (${policy.pairs.length} pairs, ${policy.limits.length} limits)`;
    functionName = 'setPolicy';
    console.log(`\n${action}`);
    for (const p of policy.pairs) console.log(`  pair   ${p.tokenIn} -> ${p.tokenOut}`);
    for (const l of policy.limits) console.log(`  limit  ${l.token}: max ${l.label}`);
    if ((await ask(`  signed with key #${s.index}. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    if (recover(digest, revealed, complement) !== publicKey(s.seed, s.index)) stop('local self-check failed, nothing sent.');
    args = [onchain, next, revealed, complement];
  } else if (cmd === 'core') {
    const file = process.argv[3];
    if (!file || !fs.existsSync(file)) stop('usage: node qv.mjs core <core.json> (see core.example.json)');
    const j = JSON.parse(fs.readFileSync(file));
    for (const k of ['reader', 'keeper', 'coreAccount', 'coreDeposit']) if (!isAddress(j[k] || '')) stop(`bad ${k} in ${file}`);
    const p = { reader: getAddress(j.reader), keeper: getAddress(j.keeper), coreAccount: getAddress(j.coreAccount), coreDeposit: getAddress(j.coreDeposit),
      maxOrderUsd: parseUnits(String(j.maxOrderUsd), 6), maxSlippageBps: Number(j.maxSlippageBps), maxQuoteAge: Number(j.maxQuoteAge),
      maxOrdersPerWindow: Number(j.maxOrdersPerWindow), window: Number(j.window), assets: (j.assets || []).map(Number) };
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'corePolicyDigest', args: [p, next] });
    action = `HyperCore rules: markets ${p.assets.join(', ')}, max ${j.maxOrderUsd} USD per order, band ${p.maxSlippageBps} bps, ${p.maxOrdersPerWindow} orders per ${p.window}s, account ${p.coreAccount}`;
    functionName = 'setCorePolicy';
    if ((await ask(`\n${action}\n  signed with key #${s.index}. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    args = [p, next, revealed, complement];
  } else if (cmd === 'send-to-core') {
    const amountIn = process.argv[3], ti = process.argv.indexOf('--token'), token = ti > 0 ? process.argv[ti + 1] : '';
    if (!amountIn || !isAddress(token)) stop('usage: node qv.mjs send-to-core <amount> --token <address>');
    const dep = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'coreDeposit' });
    if (BigInt(dep) === 0n) stop('no HyperCore rules yet. Run: node qv.mjs core <core.json>');
    const decimals = await pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' });
    const amount = parseUnits(amountIn, decimals);
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'sendToCoreDigest', args: [getAddress(token), amount, next] });
    action = `send ${amountIn} of ${token} to HyperCore via ${dep}`;
    functionName = 'sendToCore';
    if ((await ask(`\n${action}\n  Once on HyperCore, these funds are under that account's own security. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    args = [getAddress(token), amount, next, revealed, complement];
  } else if (cmd === 'recovery-prepare') {
    const b = load(BACKUP);
    const successor = b?.key0 || process.argv[3];
    if (!successor || !/^0x[0-9a-fA-F]{64}$/.test(successor)) stop('run backup-seed first (or pass the backup key #0).');
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'prepareRecoveryDigest', args: [successor, next] });
    action = `prepare recovery to backup key ${successor}`;
    functionName = 'prepareRecovery';
    if ((await ask(`\n${action}\n  24 hours after this lands, anyone can switch the vault to the backup key. Your current key can cancel until then. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    args = [successor, next, revealed, complement];
  } else if (cmd === 'recovery-cancel') {
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'cancelRecoveryDigest', args: [next] });
    action = 'cancel the prepared recovery';
    functionName = 'cancelRecovery';
    if ((await ask(`\n${action}. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    args = [next, revealed, complement];
  } else {
    digest = await pub.readContract({ address: s.vault, abi: ABI, functionName: 'rotateDigest', args: [next] });
    action = `rotate to key #${s.index + 1}`;
    functionName = 'rotate';
    if ((await ask(`\n${action}. Type SIGN: `)) !== 'SIGN') stop('cancelled, nothing signed.');
    const { revealed, complement } = signOnce(s, digest, action);
    args = [next, revealed, complement];
  }
  const w = await sender(chain);
  const rc = await submit(w, pub, s, functionName, args);
  console.log(`  done in block ${rc.blockNumber}. Now on key #${s.index}.`);
  done();
}

stop('commands: keygen | encrypt | deploy | status | policy <file> | core <file> | send-to-core <amount> --token <addr> | agent-off | withdraw <to> <amount> [--token <addr>] | rotate | backup-seed | recovery-prepare | recovery-cancel | recovery-activate | adopt-backup');
