// End-to-end test: local chain, a real vault with an agent plugged in, and a real MCP client talking to server.mjs.
//   npm test   (needs Foundry's anvil)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPublicClient, createWalletClient, http, defineChain, parseUnits, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { publicKey, sign } from './lamport.mjs';

const art = (n) => JSON.parse(fs.readFileSync(new URL(`./${n}.json`, import.meta.url)));
const V = art('HyperQuantumVault'), F = art('KeeperFeedReader'), R = art('MockV2Router'), T = art('MockToken');
const PORT = 8571, RPC = `http://127.0.0.1:${PORT}`;
const K = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'];
const anvil = spawn(process.platform === 'win32' ? 'anvil.exe' : 'anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
anvil.on('error', () => { console.error('anvil not found: install Foundry'); process.exit(1); });
await new Promise((r) => setTimeout(r, 1500));
const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http() });
const owner = createWalletClient({ account: privateKeyToAccount(K[0]), chain, transport: http() });
const AGENT = privateKeyToAccount(K[1]).address;
const deploy = async (a, args = []) => (await pub.waitForTransactionReceipt({ hash: await owner.deployContract({ abi: a.abi, bytecode: a.bytecode, args }) })).contractAddress;
const send = async (to, a, fn, args) => pub.waitForTransactionReceipt({ hash: await owner.writeContract({ address: to, abi: a.abi, functionName: fn, args }) });

let failed = 0;
const check = (label, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`); if (!cond) failed++; };
let client;
try {
  const whype = await deploy(T, ['Wrapped HYPE', 'WHYPE', 18]), usd = await deploy(T, ['Test USD', 'TUSD', 6]), scam = await deploy(T, ['Scam', 'SCAM', 18]), dex = await deploy(R);
  await send(whype, T, 'mint', [dex, parseUnits('20000', 18)]); await send(usd, T, 'mint', [dex, parseUnits('600000', 6)]); await send(scam, T, 'mint', [dex, parseUnits('1000', 18)]);
  const seed = toHex(crypto.randomBytes(32));
  const vault = await deploy(V, [publicKey(seed, 0)]);
  await send(whype, T, 'mint', [vault, parseUnits('100', 18)]); await send(usd, T, 'mint', [vault, parseUnits('3000', 6)]);
  const policy = { agent: AGENT, router: dex, pairs: [{ tokenIn: whype, tokenOut: usd }, { tokenIn: usd, tokenOut: whype }], limits: [{ token: whype, maxPerTrade: parseUnits('4', 18), dailyCap: parseUnits('10', 18) }, { token: usd, maxPerTrade: parseUnits('120', 6), dailyCap: parseUnits('600', 6) }] };
  const next = publicKey(seed, 1), d = await pub.readContract({ address: vault, abi: V.abi, functionName: 'policyDigest', args: [policy, next] });
  const sig = sign(seed, 0, d); await send(vault, V, 'setPolicy', [policy, next, sig.revealed, sig.complement]);

  client = new Client({ name: 'qa-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('./server.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], env: { ...process.env, QA_RPC: RPC, QA_VAULT: vault, QA_AGENT_KEY: K[1], QA_TOKENS: `${whype},${usd}` }, stderr: 'ignore' }));
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); const t = r.content[0].text; let j; try { j = JSON.parse(t); } catch { j = t; } return { err: !!r.isError, j, t }; };

  const tools = (await client.listTools()).tools.map((t) => t.name);
  check('lists the 10 tools', ['vault_status', 'can_swap', 'get_quote', 'swap', 'recent_activity', 'explain_rules', 'core_status', 'place_order', 'cancel_order', 'get_order'].every((n) => tools.includes(n)), tools.join(', '));
  const st = await call('vault_status');
  check('vault_status sees the agent and balances', st.j.youAreTheAgent === true && st.j.tokens[0].balance === '100', `WHYPE ${st.j.tokens[0].balance}, left today ${st.j.tokens[0].leftToday}`);
  const q = await call('get_quote', { tokenIn: whype, tokenOut: usd, amountIn: '2' });
  check('get_quote returns a price', /TUSD/.test(q.j.amountOut), q.j.amountOut);
  const dry = await call('swap', { tokenIn: whype, tokenOut: usd, amountIn: '2', dryRun: true });
  check('dry run does not move funds', dry.j.wouldSucceed === true);
  const sw = await call('swap', { tokenIn: whype, tokenOut: usd, amountIn: '3' });
  const usdBal = await pub.readContract({ address: usd, abi: T.abi, functionName: 'balanceOf', args: [vault] });
  check('swap goes through and pays the vault', sw.j.done === true && usdBal > parseUnits('3000', 6), `received ${sw.j.receivedInVault}`);
  const agentUsd = await pub.readContract({ address: usd, abi: T.abi, functionName: 'balanceOf', args: [AGENT] });
  check('agent wallet received nothing', agentUsd === 0n);
  const big = await call('swap', { tokenIn: whype, tokenOut: usd, amountIn: '50' });
  check('over the per-trade limit is refused', big.err && /OverTradeLimit/.test(big.t), big.t);
  const bad = await call('swap', { tokenIn: whype, tokenOut: scam, amountIn: '1' });
  check('a pair the owner did not allow is refused', bad.err && /PairNotAllowed/.test(bad.t), bad.t);
  const sw2 = await call('swap', { tokenIn: whype, tokenOut: usd, amountIn: '4' });
  check('second swap goes through', sw2.j?.done === true, sw2.t?.slice(0, 120));
  const cap = await call('swap', { tokenIn: whype, tokenOut: usd, amountIn: '4' });
  check('over the daily cap is refused', cap.err && /OverDailyCap/.test(cap.t), cap.t);
  const cs = await call('can_swap', { tokenIn: whype, tokenOut: usd, amountIn: '4' });
  check('can_swap explains what blocks it', cs.j.ok === false && cs.j.blockedBy.length > 0, cs.j.blockedBy?.[0]);
  const slip = await call('swap', { tokenIn: usd, tokenOut: whype, amountIn: '10', maxSlippageBps: 4000 });
  check('operator slippage ceiling holds', slip.err && /capped/.test(slip.t));
  // anvil can answer eth_getLogs a moment before the last block is indexed: ask again briefly before failing
  let act;
  for (let i = 0; i < 5; i++) { act = await call('recent_activity', { limit: 10 }); if (Array.isArray(act.j) && act.j.filter((r) => r.event === 'AgentSwap').length === 2) break; await new Promise((r) => setTimeout(r, 400)); }
  check('recent_activity lists the swaps', Array.isArray(act.j) && act.j.filter((r) => r.event === 'AgentSwap').length === 2, Array.isArray(act.j) ? act.j.map((r) => r.event).join(', ') : act.t);
  // HyperCore: the owner signs order-book rules; a keeper feed publishes the BTC quote
  const feed = await deploy(F, [owner.account.address]);
  const now = BigInt((await pub.getBlock()).timestamp);
  await send(feed, F, 'postQuotes', [[0], [10000000000000n], [10002000000000n], now]); // 100000 / 100020 USD
  const core = { reader: feed, keeper: owner.account.address, coreAccount: '0x000000000000000000000000000000000000c0de', coreDeposit: '0x00000000000000000000000000000000000b21d6',
    maxOrderUsd: parseUnits('500', 6), maxSlippageBps: 100, maxQuoteAge: 600, maxOrdersPerWindow: 3, window: 3600, assets: [0] };
  const nc = publicKey(seed, 2), dc = await pub.readContract({ address: vault, abi: V.abi, functionName: 'corePolicyDigest', args: [core, nc] });
  const sc = sign(seed, 1, dc); await send(vault, V, 'setCorePolicy', [core, nc, sc.revealed, sc.complement]);
  const cst = await call('core_status', { assets: [0, 1] });
  check('core_status sees the rules and the quote', cst.j.maxOrderUsd === '500' && cst.j.markets[0].bid === 100000 && cst.j.markets[1].allowed === false, `bid ${cst.j.markets?.[0]?.bid}`);
  const od = await call('place_order', { asset: 0, isBuy: true, price: 100010, size: 0.004, dryRun: true });
  check('order dry run is accepted', od.j.wouldBeAccepted === true, `${od.j.notionalUsd} USD`);
  const o1 = await call('place_order', { asset: 0, isBuy: true, price: 100010, size: 0.004 });
  check('order accepted by the vault', o1.j.accepted === true && o1.j.orderId === 1);
  const g1 = await call('get_order', { orderId: 1 });
  check('get_order shows it pending', g1.j.status === 'pending' && g1.j.limitPrice === 100010, g1.j.status);
  const far = await call('place_order', { asset: 0, isBuy: true, price: 90000, size: 0.001 });
  check('price outside the band is refused', far.err && /PriceOutOfBand/.test(far.t), far.t.split('.')[0]);
  const huge = await call('place_order', { asset: 0, isBuy: true, price: 100010, size: 1 });
  check('order above the USD cap is refused', huge.err && /OrderTooLarge/.test(huge.t));
  const eth = await call('place_order', { asset: 1, isBuy: true, price: 3000, size: 0.01 });
  check('a market the owner did not allow is refused', eth.err && /AssetNotAllowed/.test(eth.t));
  const cx = await call('cancel_order', { orderId: 1 });
  check('cancel_order goes through', cx.j.cancelRequested === true);
  await call('place_order', { asset: 0, isBuy: false, price: 100010, size: 0.001 });
  await call('place_order', { asset: 0, isBuy: false, price: 100010, size: 0.001 });
  const rl = await call('place_order', { asset: 0, isBuy: false, price: 100010, size: 0.001 });
  check('rate limit holds', rl.err && /RateLimited/.test(rl.t));

  // the owner cuts the agent off with the post-quantum key; the MCP can no longer trade
  const off = { agent: '0x0000000000000000000000000000000000000000', router: '0x0000000000000000000000000000000000000000', pairs: [], limits: [] };
  const n2 = publicKey(seed, 3), d2 = await pub.readContract({ address: vault, abi: V.abi, functionName: 'policyDigest', args: [off, n2] });
  const s2 = sign(seed, 2, d2); await send(vault, V, 'setPolicy', [off, n2, s2.revealed, s2.complement]);
  const after = await call('swap', { tokenIn: usd, tokenOut: whype, amountIn: '10' });
  check('after the owner cuts it off, the agent is refused', after.err && /NotAgent|not the vault/.test(after.t), after.t);
} catch (e) { console.error(e); failed++; }
finally { await client?.close().catch(() => {}); anvil.kill(); }
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
