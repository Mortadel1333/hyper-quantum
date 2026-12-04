// Local demo of Quantum Agent: a trading agent trades from a post-quantum vault,
// then its key is "broken" and the attacker still cannot take anything out.
//   npm run demo:agent   (needs Foundry's anvil)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, formatUnits, http, parseUnits, toHex, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { publicKey, sign } from './lamport.mjs';
import { makeAgent } from './agent.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const art = (n) => JSON.parse(fs.readFileSync(path.join(here, `${n}.json`)));
const V = art('QuantumAgentVault'), R = art('MockV2Router'), T = art('MockToken');
const PORT = 8562, RPC = `http://127.0.0.1:${PORT}`;
// anvil's well-known dev keys: local chain only
const K = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'];
const c = { g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, b: (s) => `\x1b[36m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m`, w: (s) => `\x1b[1m${s}\x1b[0m` };
const quiet = process.argv.includes('--json');
const out = (...a) => { if (!quiet) console.log(...a); };

const anvil = spawn(process.platform === 'win32' ? 'anvil.exe' : 'anvil', ['--port', String(PORT), '--silent', '--chain-id', '99901'], { stdio: 'ignore' });
anvil.on('error', () => { console.error('anvil not found. Install Foundry: https://getfoundry.sh'); process.exit(1); });
await new Promise((r) => setTimeout(r, 1500));
const chain = defineChain({ id: 99901, name: 'local test chain', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http() });
const wal = (k) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http() });
const owner = wal(K[0]), agentW = wal(K[1]), market = wal(K[2]);
const agentAddr = agentW.account.address;
const result = { trades: 0, refused: [] };
let code = 1;

async function deploy(w, a, args = []) { const h = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args }); return (await pub.waitForTransactionReceipt({ hash: h })).contractAddress; }
async function send(w, address, a, functionName, args) { const { request } = await pub.simulateContract({ account: w.account, address, abi: a.abi, functionName, args }); const h = await w.writeContract(request); return pub.waitForTransactionReceipt({ hash: h }); }
async function tryCall(w, address, a, functionName, args) {
  try { await send(w, address, a, functionName, args); return 'ACCEPTED'; } catch (e) { const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null; return r?.data?.errorName || r?.reason || e.shortMessage; }
}
const bal = (t, who) => pub.readContract({ address: t, abi: T.abi, functionName: 'balanceOf', args: [who] });

try {
  out(c.w('\nQuantum Agent: local demo (anvil, chain 99901, test tokens and a test DEX)\n'));
  const whype = await deploy(owner, T, ['Wrapped HYPE', 'WHYPE', 18]);
  const usd = await deploy(owner, T, ['Test USD', 'TUSD', 6]);
  const thief = await deploy(owner, T, ['Attacker coin', 'SCAM', 18]);
  const dex = await deploy(owner, R);
  await send(owner, whype, T, 'mint', [dex, parseUnits('20000', 18)]);
  await send(owner, usd, T, 'mint', [dex, parseUnits('600000', 6)]); // 1 WHYPE = 30 TUSD
  await send(owner, thief, T, 'mint', [dex, parseUnits('1000000', 18)]);

  // 1. owner: seed + vault, funded
  const seed = toHex(crypto.randomBytes(32)); let idx = 0;
  const vault = await deploy(owner, V, [publicKey(seed, 0)]);
  await send(owner, whype, T, 'mint', [vault, parseUnits('100', 18)]);
  await send(owner, usd, T, 'mint', [vault, parseUnits('3000', 6)]);
  out(`${c.b('1.')} Vault ${vault} holds 100 WHYPE + 3000 TUSD. Only the owner's post-quantum seed controls it.`);

  // 2. owner signs the agent's rules with Lamport
  const lamport = async (fn, digestFn, build) => {
    const next = publicKey(seed, idx + 1);
    const digest = await pub.readContract({ address: vault, abi: V.abi, functionName: digestFn, args: build(next) });
    const { revealed, complement } = sign(seed, idx, digest);
    await send(owner, vault, V, fn, [...build(next), revealed, complement]); idx++;
  };
  const policy = {
    agent: agentAddr, router: dex,
    pairs: [{ tokenIn: whype, tokenOut: usd }, { tokenIn: usd, tokenOut: whype }],
    limits: [{ token: whype, maxPerTrade: parseUnits('4', 18), dailyCap: parseUnits('20', 18) }, { token: usd, maxPerTrade: parseUnits('120', 6), dailyCap: parseUnits('600', 6) }],
  };
  await lamport('setPolicy', 'policyDigest', (next) => [policy, next]);
  out(`${c.b('2.')} Owner plugged in agent ${agentAddr} with a ${c.g('post-quantum signature')}: WHYPE/TUSD only, 4 WHYPE or 120 TUSD per trade, 20 WHYPE or 600 TUSD per day.`);

  // 3. the agent trades while the market moves
  out(`${c.b('3.')} The agent rebalances 50/50 while the market moves:`);
  const agent = await makeAgent({ rpc: RPC, key: K[1], vault, base: whype, quote: usd, say: (m) => out(c.d('   agent  ') + m) });
  const moves = [['buy', '900'], ['buy', '600'], ['sell', '1500'], ['sell', '900']];
  for (const [side, amt] of moves) {
    if (side === 'buy') { await send(market, usd, T, 'mint', [market.account.address, parseUnits(String(Number(amt) * 30), 6)]); await send(market, usd, T, 'approve', [dex, 2n ** 255n]); await send(market, dex, R, 'swapExactTokensForTokens', [parseUnits(String(Number(amt) * 30), 6), 0n, [usd, whype], market.account.address, 2n ** 40n]); }
    else { await send(market, whype, T, 'mint', [market.account.address, parseUnits(amt, 18)]); await send(market, whype, T, 'approve', [dex, 2n ** 255n]); await send(market, dex, R, 'swapExactTokensForTokens', [parseUnits(amt, 18), 0n, [whype, usd], market.account.address, 2n ** 40n]); }
    out(c.d(`   market someone ${side}s ${amt} WHYPE worth`));
    const r = await agent.step(); if (r.traded) result.trades++;
  }

  // 4. the agent key is broken
  out(`\n${c.b('4.')} ${c.r('Suppose a quantum computer broke the agent key.')} The attacker tries everything with it:`);
  const tries = [
    ['withdraw 50 WHYPE to himself', 'withdraw', [whype, agentAddr, parseUnits('50', 18), publicKey(seed, 99), Array(256).fill('0x' + '11'.repeat(32)), Array(256).fill('0x' + '22'.repeat(32))]],
    ['swap WHYPE into his own coin', 'agentSwap', [whype, thief, parseUnits('1', 18), 0n]],
    ['dump 50 WHYPE in one trade', 'agentSwap', [whype, usd, parseUnits('50', 18), 0n]],
    ['plug in his own agent', 'setPolicy', [{ ...policy, agent: agentAddr }, publicKey(seed, 99), Array(256).fill('0x' + '11'.repeat(32)), Array(256).fill('0x' + '22'.repeat(32))]],
  ];
  for (const [label, fn, args] of tries) { const r = await tryCall(agentW, vault, V, fn, args); result.refused.push([label, r]); out(`   ${label.padEnd(34)} ${r === 'ACCEPTED' ? c.r(r) : c.g('refused: ' + r)}`); }
  const agentLoot = (await bal(whype, agentAddr)) + (await bal(usd, agentAddr)) + (await bal(thief, vault));
  out(`   tokens that left the vault: ${agentLoot === 0n ? c.g('none') : c.r(String(agentLoot))}`);

  // 5. owner cuts the agent off and withdraws, post-quantum
  await lamport('setPolicy', 'policyDigest', (next) => [{ agent: '0x0000000000000000000000000000000000000000', router: '0x0000000000000000000000000000000000000000', pairs: [], limits: [] }, next]);
  const after = await agent.step();
  const alice = getAddress('0x00000000000000000000000000000000000a11ce');
  await lamport('withdraw', 'withdrawDigest', (next) => [whype, alice, parseUnits('10', 18), next]);
  out(`\n${c.b('5.')} Owner cut the agent off (${after.stopped ? c.g('agent stops') : c.r('agent still active')}) and withdrew 10 WHYPE, both with ${c.g('post-quantum signatures')}. Key now #${idx}.`);
  const [w1, u1] = [await bal(whype, vault), await bal(usd, vault)];
  out(`   vault now ${formatUnits(w1, 18).slice(0, 8)} WHYPE + ${formatUnits(u1, 6).slice(0, 8)} TUSD, alice got ${formatUnits(await bal(whype, alice), 18)} WHYPE`);
  const ok = result.trades > 0 && result.refused.every(([, r]) => r !== 'ACCEPTED') && agentLoot === 0n && after.stopped;
  out(ok ? c.g('\nAll checks passed.\n') : c.r('\nA check failed.\n'));
  if (quiet) console.log(JSON.stringify({ ok, ...result, vault }));
  code = ok ? 0 : 1;
} catch (e) { console.error(e); } finally { anvil.kill(); process.exit(code); }
