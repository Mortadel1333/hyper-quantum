#!/usr/bin/env node
// Hyper Quantum MCP server.
// Lets an AI agent (Claude, any MCP client) trade from a QuantumAgentVault with the agent key only.
// The vault enforces the rules on-chain: allowed pairs, one router, per-trade and per-day limits,
// output always back into the vault. The owner's post-quantum seed is never given to this server,
// so nothing here can withdraw, change the rules, or plug in another agent.
//
// Env:
//   QA_RPC        RPC URL of the chain the vault lives on (required)
//   QA_VAULT      vault address (required)
//   QA_AGENT_KEY  the agent's private key, used to sign agentSwap (optional: without it the server is read-only)
//   QA_TOKENS     comma-separated token addresses to report in vault_status (optional)
//   QA_MAX_SLIPPAGE_BPS  hard ceiling on slippage the AI may ask for (default 300 = 3%)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  createPublicClient, createWalletClient, http, defineChain, erc20Abi, formatUnits, parseUnits, getAddress, isAddress,
  BaseError, ContractFunctionRevertedError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const here = path.dirname(fileURLToPath(import.meta.url));
const { abi: VAULT_ABI } = JSON.parse(fs.readFileSync(path.join(here, 'HyperQuantumVault.json')));
const READER_ABI = [{ type: 'function', name: 'bbo', stateMutability: 'view', inputs: [{ type: 'uint32' }], outputs: [{ type: 'uint64' }, { type: 'uint64' }, { type: 'uint64' }] }];
const TIF = { gtc: 0, ioc: 1, alo: 2 };
const ROUTER_ABI = [{ type: 'function', name: 'getAmountsOut', stateMutability: 'view', inputs: [{ type: 'uint256' }, { type: 'address[]' }], outputs: [{ type: 'uint256[]' }] }];
const ZERO = '0x0000000000000000000000000000000000000000';

const env = process.env;
if (!env.QA_RPC || !env.QA_VAULT || !isAddress(env.QA_VAULT)) {
  console.error('Set QA_RPC and QA_VAULT (and QA_AGENT_KEY to allow swaps).');
  process.exit(1);
}
const MAX_SLIP = Number(env.QA_MAX_SLIPPAGE_BPS || 300);
const VAULT = getAddress(env.QA_VAULT);
const probe = createPublicClient({ transport: http(env.QA_RPC) });
const chainId = await probe.getChainId();
const chain = defineChain({ id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: 'native', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [env.QA_RPC] } } });
const pub = createPublicClient({ chain, transport: http(env.QA_RPC) });
const account = env.QA_AGENT_KEY ? privateKeyToAccount(env.QA_AGENT_KEY) : null;
const wallet = account ? createWalletClient({ account, chain, transport: http(env.QA_RPC) }) : null;

const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const TOK = {};
async function token(addr) {
  const a = getAddress(addr);
  if (!TOK[a]) {
    const [decimals, symbol] = await Promise.all([read(a, erc20Abi, 'decimals'), read(a, erc20Abi, 'symbol').catch(() => a.slice(0, 8))]);
    TOK[a] = { address: a, decimals: Number(decimals), symbol };
  }
  return TOK[a];
}
const fmt = (raw, t) => formatUnits(raw, t.decimals);
const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });
const reason = (e) => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  return r?.data?.errorName || r?.reason || e.shortMessage || e.message;
};
const EXPLAIN = {
  NotAgent: 'This key is not the vault\'s agent. The owner never plugged it in, or cut it off.',
  PairNotAllowed: 'The owner did not allow this pair.',
  OverTradeLimit: 'The amount is above the per-trade limit the owner signed.',
  OverDailyCap: 'This trade would go over today\'s limit for this token. The limit resets at 00:00 UTC.',
  Slippage: 'The pool returned less than the minimum. Try a smaller amount or a wider slippage.',
};

async function vaultInfo() {
  const [agent, router, nonce, version] = await Promise.all(['agent', 'router', 'nonce', 'policyVersion'].map((f) => read(VAULT, VAULT_ABI, f)));
  return { agent: getAddress(agent), router: getAddress(router), keyIndex: Number(nonce), policyVersion: Number(version) };
}
async function limitsOf(t) {
  const [maxPerTrade, dailyCap, spentToday] = await read(VAULT, VAULT_ABI, 'limitOf', [t.address]);
  return { maxPerTrade, dailyCap, spentToday, leftToday: dailyCap > spentToday ? dailyCap - spentToday : 0n };
}

const server = new McpServer({ name: 'hyper-quantum', version: '1.1.0' }, {
  instructions:
    'Tools for a trading agent plugged into a Hyper Quantum vault. You can swap allowed pairs through a DEX, and place orders on HyperCore order books, within the owner\'s signed limits. ' +
    'Swaps always pay out back into the vault. You cannot withdraw or change the rules: those need the owner\'s post-quantum seed, which this server never has. ' +
    'Check vault_status and get_quote before swap. Never retry a refused swap with a bigger amount.',
});

server.registerTool('vault_status', {
  title: 'Vault status',
  description: 'The vault\'s agent, router, key index, token balances, and for each token the per-trade limit, daily cap, and what is left today. Pass tokens to include, or set QA_TOKENS.',
  inputSchema: { tokens: z.array(z.string()).optional().describe('Token addresses to report') },
  annotations: { readOnlyHint: true },
}, async ({ tokens }) => {
  const list = (tokens?.length ? tokens : (env.QA_TOKENS || '').split(',')).map((s) => s.trim()).filter(Boolean);
  if (list.some((a) => !isAddress(a))) return fail('One of the token addresses is not valid.');
  const info = await vaultInfo();
  const me = account?.address || null;
  const rows = [];
  for (const a of list) {
    const t = await token(a);
    const [bal, l] = await Promise.all([read(t.address, erc20Abi, 'balanceOf', [VAULT]), limitsOf(t)]);
    rows.push({ token: t.symbol, address: t.address, balance: fmt(bal, t), maxPerTrade: fmt(l.maxPerTrade, t), dailyCap: fmt(l.dailyCap, t), soldToday: fmt(l.spentToday, t), leftToday: fmt(l.leftToday, t) });
  }
  return text({
    vault: VAULT, chainId,
    agent: info.agent === ZERO ? 'none (trading is off)' : info.agent,
    youAreTheAgent: me ? me === info.agent : 'no agent key configured, read-only',
    router: info.router === ZERO ? 'none' : info.router,
    ownerKeyIndex: info.keyIndex,
    tokens: rows,
  });
});

server.registerTool('can_swap', {
  title: 'Check a swap against the rules',
  description: 'Checks, without sending anything, whether a swap would be accepted: pair allowed, under the per-trade limit, under today\'s cap. Says which rule blocks it if not.',
  inputSchema: { tokenIn: z.string(), tokenOut: z.string(), amountIn: z.string().describe('Amount of tokenIn, in token units, e.g. "2.5"') },
  annotations: { readOnlyHint: true },
}, async ({ tokenIn, tokenOut, amountIn }) => {
  if (!isAddress(tokenIn) || !isAddress(tokenOut)) return fail('tokenIn and tokenOut must be addresses.');
  const [ti, info] = await Promise.all([token(tokenIn), vaultInfo()]);
  let amt; try { amt = parseUnits(amountIn, ti.decimals); } catch { return fail(`amountIn must be a number of ${ti.symbol}.`); }
  const checks = [];
  if (!account) checks.push('No agent key configured, so this server cannot swap.');
  else if (account.address !== info.agent) checks.push(EXPLAIN.NotAgent);
  if (!(await read(VAULT, VAULT_ABI, 'pairAllowed', [getAddress(tokenIn), getAddress(tokenOut)]))) checks.push(EXPLAIN.PairNotAllowed);
  const l = await limitsOf(ti);
  if (amt === 0n || amt > l.maxPerTrade) checks.push(`${EXPLAIN.OverTradeLimit} Max per trade: ${fmt(l.maxPerTrade, ti)} ${ti.symbol}.`);
  if (amt > l.leftToday) checks.push(`${EXPLAIN.OverDailyCap} Left today: ${fmt(l.leftToday, ti)} ${ti.symbol}.`);
  const bal = await read(ti.address, erc20Abi, 'balanceOf', [VAULT]);
  if (amt > bal) checks.push(`The vault only holds ${fmt(bal, ti)} ${ti.symbol}.`);
  return text(checks.length ? { ok: false, blockedBy: checks } : { ok: true, maxPerTrade: fmt(l.maxPerTrade, ti), leftToday: fmt(l.leftToday, ti) });
});

server.registerTool('get_quote', {
  title: 'Quote a swap',
  description: 'Asks the vault\'s router how much tokenOut the vault would get for amountIn of tokenIn, and the implied price.',
  inputSchema: { tokenIn: z.string(), tokenOut: z.string(), amountIn: z.string() },
  annotations: { readOnlyHint: true },
}, async ({ tokenIn, tokenOut, amountIn }) => {
  if (!isAddress(tokenIn) || !isAddress(tokenOut)) return fail('tokenIn and tokenOut must be addresses.');
  const [ti, to, info] = await Promise.all([token(tokenIn), token(tokenOut), vaultInfo()]);
  if (info.router === ZERO) return fail('The vault has no router set: no agent is plugged in.');
  let amt; try { amt = parseUnits(amountIn, ti.decimals); } catch { return fail(`amountIn must be a number of ${ti.symbol}.`); }
  const [, out] = await read(info.router, ROUTER_ABI, 'getAmountsOut', [amt, [ti.address, to.address]]);
  const price = Number(fmt(out, to)) / Number(amountIn);
  return text({ amountIn: `${amountIn} ${ti.symbol}`, amountOut: `${fmt(out, to)} ${to.symbol}`, price: `${price} ${to.symbol} per ${ti.symbol}` });
});

server.registerTool('swap', {
  title: 'Swap inside the vault',
  description: 'Sells amountIn of tokenIn for tokenOut through the vault\'s router with agentSwap. The output lands in the vault, never in the agent wallet. The vault refuses anything outside the owner\'s rules. Use dryRun to simulate without sending.',
  inputSchema: {
    tokenIn: z.string(), tokenOut: z.string(), amountIn: z.string(),
    maxSlippageBps: z.number().int().min(1).max(5000).default(100).describe('Max slippage vs the current quote, in basis points (100 = 1%)'),
    dryRun: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, async ({ tokenIn, tokenOut, amountIn, maxSlippageBps, dryRun }) => {
  if (!account) return fail('No agent key configured (QA_AGENT_KEY). This server is read-only.');
  if (!isAddress(tokenIn) || !isAddress(tokenOut)) return fail('tokenIn and tokenOut must be addresses.');
  if (maxSlippageBps > MAX_SLIP) return fail(`maxSlippageBps is capped at ${MAX_SLIP} by the operator.`);
  const [ti, to, info] = await Promise.all([token(tokenIn), token(tokenOut), vaultInfo()]);
  if (account.address !== info.agent) return fail(EXPLAIN.NotAgent);
  let amt; try { amt = parseUnits(amountIn, ti.decimals); } catch { return fail(`amountIn must be a number of ${ti.symbol}.`); }
  const [, q] = await read(info.router, ROUTER_ABI, 'getAmountsOut', [amt, [ti.address, to.address]]);
  const minOut = (q * BigInt(10000 - maxSlippageBps)) / 10000n;
  let request;
  try {
    ({ request } = await pub.simulateContract({ account, address: VAULT, abi: VAULT_ABI, functionName: 'agentSwap', args: [ti.address, to.address, amt, minOut] }));
  } catch (e) {
    const r = reason(e); return fail(`Refused by the vault: ${r}. ${EXPLAIN[r] || ''}`.trim());
  }
  if (dryRun) return text({ wouldSucceed: true, amountIn: `${amountIn} ${ti.symbol}`, expectedOut: `${fmt(q, to)} ${to.symbol}`, minOut: `${fmt(minOut, to)} ${to.symbol}` });
  const before = await read(to.address, erc20Abi, 'balanceOf', [VAULT]);
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') return fail(`The transaction reverted: ${hash}`);
  const after = await read(to.address, erc20Abi, 'balanceOf', [VAULT]);
  return text({ done: true, tx: hash, sold: `${amountIn} ${ti.symbol}`, receivedInVault: `${fmt(after - before, to)} ${to.symbol}` });
});

const px8 = (x) => Number(x) / 1e8;
const ERR_CORE = {
  AssetNotAllowed: 'The owner did not allow this HyperCore market.',
  StaleQuote: 'The HyperCore quote the vault sees is too old. Wait for a fresh one.',
  PriceOutOfBand: 'The limit price is too far from the HyperCore mid. Stay inside the band.',
  OrderTooLarge: 'The order is above the USD size cap. Reduce-only orders are not capped.',
  RateLimited: 'Too many orders in the current window.',
  NotAgent: EXPLAIN.NotAgent,
};

server.registerTool('core_status', {
  title: 'HyperCore rules and quotes',
  description: 'The HyperCore account the vault trades, its rules (size cap in USD, price band, quote freshness, rate limit), and the current best bid/ask the vault sees for the given markets.',
  inputSchema: { assets: z.array(z.number().int().min(0)).default([0]).describe('HyperCore market ids, e.g. 0 = BTC, 1 = ETH') },
  annotations: { readOnlyHint: true },
}, async ({ assets }) => {
  const f = ['coreAccount', 'reader', 'maxOrderUsd', 'maxSlippageBps', 'maxQuoteAge', 'maxOrdersPerWindow', 'window', 'ordersInWindow'];
  const v = await Promise.all(f.map((x) => read(VAULT, VAULT_ABI, x)));
  const o = Object.fromEntries(f.map((k, i) => [k, v[i]]));
  if (BigInt(o.coreAccount) === 0n) return text('No HyperCore rules set on this vault yet.');
  const now = Math.floor(Date.now() / 1000), rows = [];
  for (const a of assets) {
    const allowed = await read(VAULT, VAULT_ABI, 'assetAllowed', [a]);
    const [bid, ask, at] = await read(o.reader, READER_ABI, 'bbo', [a]);
    rows.push({ asset: a, allowed, bid: px8(bid), ask: px8(ask), quoteAgeSec: at ? now - Number(at) : null });
  }
  return text({ coreAccount: o.coreAccount, maxOrderUsd: formatUnits(o.maxOrderUsd, 6), priceBandBps: Number(o.maxSlippageBps), maxQuoteAgeSec: Number(o.maxQuoteAge), ordersPerWindow: `${Number(o.maxOrdersPerWindow)} per ${Number(o.window)}s`, markets: rows });
});

server.registerTool('place_order', {
  title: 'Place a HyperCore order',
  description: 'Submits a limit order to the vault, which checks it against the owner\'s HyperCore rules before it exists (allowed market, fresh quote, price within the band, USD size cap, rate limit) and then emits it for execution on HyperCore. Prices and sizes are plain numbers (e.g. price 100250.5, size 0.01). Use dryRun to check without sending.',
  inputSchema: {
    asset: z.number().int().min(0), isBuy: z.boolean(), price: z.number().positive(), size: z.number().positive(),
    reduceOnly: z.boolean().default(false), tif: z.enum(['gtc', 'ioc', 'alo']).default('gtc'), dryRun: z.boolean().default(false),
  },
  annotations: { destructiveHint: false, openWorldHint: true },
}, async ({ asset, isBuy, price, size, reduceOnly, tif, dryRun }) => {
  if (!account) return fail('No agent key configured (QA_AGENT_KEY). This server is read-only.');
  const toE8 = (x) => BigInt(Math.round(x * 1e8));
  const args = [asset, isBuy, toE8(price), toE8(size), reduceOnly, TIF[tif]];
  let request, result;
  try { ({ request, result } = await pub.simulateContract({ account, address: VAULT, abi: VAULT_ABI, functionName: 'submitOrder', args })); }
  catch (e) { const r = reason(e); return fail(`Refused by the vault: ${r}. ${ERR_CORE[r] || EXPLAIN[r] || ''}`.trim()); }
  const usd = (price * size).toFixed(2);
  if (dryRun) return text({ wouldBeAccepted: true, orderId: Number(result), notionalUsd: usd });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') return fail(`The transaction reverted: ${hash}`);
  return text({ accepted: true, orderId: Number(result), tx: hash, side: isBuy ? 'buy' : 'sell', asset, price, size, notionalUsd: usd, note: 'Accepted by the vault and emitted for execution on HyperCore. Check get_order for the fill.' });
});

server.registerTool('cancel_order', {
  title: 'Cancel a HyperCore order',
  description: 'Asks for an open order to be cancelled on HyperCore.',
  inputSchema: { orderId: z.number().int().min(1) },
  annotations: { destructiveHint: false, openWorldHint: true },
}, async ({ orderId }) => {
  if (!account) return fail('No agent key configured (QA_AGENT_KEY). This server is read-only.');
  try {
    const { request } = await pub.simulateContract({ account, address: VAULT, abi: VAULT_ABI, functionName: 'cancelOrder', args: [BigInt(orderId)] });
    const hash = await wallet.writeContract(request); await pub.waitForTransactionReceipt({ hash });
    return text({ cancelRequested: true, orderId, tx: hash });
  } catch (e) { const r = reason(e); return fail(`Refused by the vault: ${r}.`); }
});

server.registerTool('get_order', {
  title: 'Order status',
  description: 'Status of a HyperCore order placed through the vault: pending, filled, partially filled, cancelled or rejected, with fill size and average price.',
  inputSchema: { orderId: z.number().int().min(1) },
  annotations: { readOnlyHint: true },
}, async ({ orderId }) => {
  const o = await read(VAULT, VAULT_ABI, 'orders', [BigInt(orderId)]);
  const st = ['none', 'pending', 'filled', 'partially filled', 'cancelled', 'rejected'][Number(o[6])];
  if (st === 'none') return fail('No order with this id.');
  return text({ orderId, asset: Number(o[0]), side: o[1] ? 'buy' : 'sell', reduceOnly: o[2], limitPrice: px8(o[4]), size: px8(o[5]), status: st, filled: px8(o[7]), avgPrice: px8(o[8]) });
});

server.registerTool('recent_activity', {
  title: 'Recent vault activity',
  description: 'Latest agent swaps, rule changes, withdrawals and key rotations on the vault.',
  inputSchema: { blocks: z.number().int().min(1).max(200000).default(5000).describe('How many recent blocks to scan'), limit: z.number().int().min(1).max(100).default(20) },
  annotations: { readOnlyHint: true },
}, async ({ blocks, limit }) => {
  const head = await pub.getBlockNumber();
  const fromBlock = head > BigInt(blocks) ? head - BigInt(blocks) : 0n;
  const logs = await pub.getContractEvents({ address: VAULT, abi: VAULT_ABI, fromBlock, toBlock: head });
  const rows = [];
  for (const l of logs.slice(-limit).reverse()) {
    const a = l.args, row = { event: l.eventName, block: Number(l.blockNumber), tx: l.transactionHash };
    if (l.eventName === 'AgentSwap') {
      const [ti, to] = await Promise.all([token(a.tokenIn), token(a.tokenOut)]);
      Object.assign(row, { sold: `${fmt(a.amountIn, ti)} ${ti.symbol}`, received: `${fmt(a.amountOut, to)} ${to.symbol}` });
    } else if (l.eventName === 'PolicySet') Object.assign(row, { agent: a.agent === ZERO ? 'cut off' : a.agent, keyRetired: Number(a.nonce) });
    else if (l.eventName === 'Withdrawn') { const t = a.token === ZERO ? { symbol: 'native', decimals: 18 } : await token(a.token); Object.assign(row, { amount: `${fmt(a.amount, t)} ${t.symbol}`, to: a.to, paid: a.sent, keyRetired: Number(a.nonce) }); }
    rows.push(row);
  }
  return text(rows.length ? rows : `No events in the last ${blocks} blocks.`);
});

server.registerTool('explain_rules', {
  title: 'What this agent can and cannot do',
  description: 'Plain explanation of the vault\'s security model, for the AI and for the user.',
  annotations: { readOnlyHint: true },
}, async () => text(
  'You trade with an ordinary key that can only call agentSwap and submitOrder/cancelOrder on this vault. Every swap must use a pair the owner allowed, go through the owner\'s router, ' +
  'stay under the per-trade and per-day limits, and its output always lands back in the vault. Every HyperCore order must be on an allowed market, priced inside the band around a fresh mid, ' +
  'under the USD size cap (reduce-only orders excepted) and the rate limit. You cannot withdraw, send capital to HyperCore, change the rules, or plug in another agent: ' +
  'those need the owner\'s Lamport signature (hash-based, post-quantum), made from a seed this server never sees. If your key leaks or is broken, the worst ' +
  'case is bad trades inside today\'s limit. The contract is not audited.'));

await server.connect(new StdioServerTransport());
console.error(`quantum-agent MCP ready: vault ${VAULT} on chain ${chainId}${account ? `, agent ${account.address}` : ', read-only'}`);
