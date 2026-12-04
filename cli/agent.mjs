#!/usr/bin/env node
// Quantum Agent: a trading agent that trades from a QuantumAgentVault.
// It holds an ordinary key, used only to pay gas and call agentSwap. It never holds the vault seed,
// so even a stolen or quantum-broken agent key cannot move funds out: the vault only lets it swap
// allowed pairs, within the limits the owner signed, and every swap output lands back in the vault.
//
// Strategy: keep a target weight between two tokens (default 50/50 by value). When the price moves the
// mix away from the target by more than the band, it trades back towards it: it sells what went up and
// buys what went down. Simple, explainable, and every trade is bounded by the on-chain limits.
//
//   AGENT_KEY=0x... VAULT=0x... node agent.mjs [--once]
// Env: QA_RPC (your chain's RPC), BASE (token priced in QUOTE), QUOTE, TARGET (weight of BASE, default 0.5),
//      BAND (default 0.03), SLIPPAGE (default 0.01), EVERY (seconds, default 30)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, defineChain, erc20Abi, formatUnits, getAddress, BaseError, ContractFunctionRevertedError } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const here = path.dirname(fileURLToPath(import.meta.url));
const { abi } = JSON.parse(fs.readFileSync(path.join(here, 'QuantumAgentVault.json')));
const ROUTER_ABI = [{ type: 'function', name: 'getAmountsOut', stateMutability: 'view', inputs: [{ type: 'uint256' }, { type: 'address[]' }], outputs: [{ type: 'uint256[]' }] }];
const env = process.env;
const RPC = env.QA_RPC || env.ELYSIUM_RPC || 'https://rpc.elysium.kinetiq.xyz';
const TARGET = Number(env.TARGET || 0.5), BAND = Number(env.BAND || 0.03), SLIP = Number(env.SLIPPAGE || 0.01), EVERY = Number(env.EVERY || 30);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

export async function makeAgent({ rpc = RPC, key = env.AGENT_KEY, vault = env.VAULT, base = env.BASE, quote = env.QUOTE, target = TARGET, band = BAND, slip = SLIP, say = log } = {}) {
  if (!key || !vault || !base || !quote) throw new Error('set AGENT_KEY, VAULT, BASE and QUOTE');
  const probe = createPublicClient({ transport: http(rpc) });
  const id = await probe.getChainId();
  const chain = defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc) });
  const account = privateKeyToAccount(key);
  const w = createWalletClient({ account, chain, transport: http(rpc) });
  vault = getAddress(vault); base = getAddress(base); quote = getAddress(quote);
  const read = (address, functionName, args = [], a = erc20Abi) => pub.readContract({ address, abi: a, functionName, args });
  const [bDec, qDec, bSym, qSym] = await Promise.all([read(base, 'decimals'), read(quote, 'decimals'), read(base, 'symbol'), read(quote, 'symbol')]);

  async function step() {
    const [agentOnChain, router] = await Promise.all([read(vault, 'agent', [], abi), read(vault, 'router', [], abi)]);
    if (getAddress(agentOnChain) !== account.address) { say(`not the vault's agent (it is ${agentOnChain}). The owner has cut this agent off or never plugged it in.`); return { stopped: true }; }
    const [bBal, qBal] = await Promise.all([read(base, 'balanceOf', [vault]), read(quote, 'balanceOf', [vault])]);
    const unit = 10n ** BigInt(bDec);
    const [, px] = await read(router, 'getAmountsOut', [unit, [base, quote]], ROUTER_ABI); // QUOTE per 1 BASE
    const price = Number(formatUnits(px, qDec));
    const bVal = Number(formatUnits(bBal, bDec)) * price, qVal = Number(formatUnits(qBal, qDec));
    const total = bVal + qVal, wBase = total ? bVal / total : 0;
    say(`${bSym} ${Number(formatUnits(bBal, bDec)).toFixed(3)} + ${qSym} ${qVal.toFixed(2)} | price ${price.toFixed(4)} | ${bSym} weight ${(wBase * 100).toFixed(1)}% (target ${target * 100}%)`);
    if (Math.abs(wBase - target) <= band) return { idle: true, price, wBase };
    const sellBase = wBase > target;
    const [tin, tout, dIn] = sellBase ? [base, quote, bDec] : [quote, base, qDec];
    const want = Math.abs(wBase - target) * total; // value to move, in QUOTE
    const [maxPerTrade, dailyCap, spent] = await read(vault, 'limitOf', [tin], abi);
    let amountIn = sellBase ? BigInt(Math.floor((want / price) * 10 ** bDec)) : BigInt(Math.floor(want * 10 ** qDec));
    const room = dailyCap > spent ? dailyCap - spent : 0n;
    if (amountIn > maxPerTrade) amountIn = maxPerTrade;
    if (amountIn > room) amountIn = room;
    if (amountIn === 0n) { say(`wants to ${sellBase ? 'sell' : 'buy'} ${bSym} but the daily limit is used up. Waiting.`); return { capped: true }; }
    const [, q] = await read(router, 'getAmountsOut', [amountIn, [tin, tout]], ROUTER_ABI);
    const minOut = (q * BigInt(Math.floor((1 - slip) * 10000))) / 10000n;
    try {
      const { request } = await pub.simulateContract({ account, address: vault, abi, functionName: 'agentSwap', args: [tin, tout, amountIn, minOut] });
      const hash = await w.writeContract(request);
      const rc = await pub.waitForTransactionReceipt({ hash });
      say(`${sellBase ? 'SELL' : 'BUY '} ${bSym}: ${formatUnits(amountIn, dIn)} ${sellBase ? bSym : qSym} in, tx ${hash.slice(0, 10)}… ${rc.status}`);
      return { traded: true, hash, sellBase, amountIn };
    } catch (e) {
      const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      say(`swap refused by the vault: ${r?.data?.errorName || e.shortMessage || e.message}`);
      return { refused: r?.data?.errorName || 'error' };
    }
  }
  return { step, account, pub, w, chain };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = await makeAgent().catch((e) => { console.error(e.message); process.exit(1); });
  log(`agent ${a.account.address} on vault ${env.VAULT}. It can only swap inside the vault, within the owner's signed limits.`);
  for (;;) {
    const r = await a.step().catch((e) => (log('error', e.shortMessage || e.message), {}));
    if (r.stopped || process.argv.includes('--once')) break;
    await new Promise((res) => setTimeout(res, EVERY * 1000));
  }
}
