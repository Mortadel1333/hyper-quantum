#!/usr/bin/env bash
# End-to-end test of the owner CLI on a local chain: encrypted seed, HyperCore rules, capital to HyperCore,
# backup seed, 24-hour recovery, adoption of the backup, then a withdrawal signed by the backup seed.
set -eu
cd "$(dirname "$0")"
PORT=8592; anvil --port $PORT --silent & AN=$!; trap 'kill $AN' EXIT; sleep 2
export QA_RPC=http://127.0.0.1:$PORT QV_HOME=$(mktemp -d) QV_PASSPHRASE='ci passphrase long enough'
export SENDER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
ok() { echo "PASS  $1"; }
expect() { if printf '%s' "$1" | grep -q "$2"; then ok "$3"; else echo "FAIL  $3"; printf '%s\n' "$1"; exit 1; fi; }
node qv.mjs keygen </dev/null >/dev/null
expect "$(cat "$QV_HOME/state.json")" seedEnc 'seed file has the encrypted seed'
if grep -q '"seed"' "$QV_HOME/state.json"; then echo 'FAIL  plain seed on disk'; exit 1; fi
echo DEPLOY | node qv.mjs deploy >/dev/null
VAULT=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$QV_HOME/state.json')).vault)")
node --input-type=module -e "
import fs from 'fs';import {createWalletClient,createPublicClient,http,defineChain,parseUnits} from 'viem';import {privateKeyToAccount} from 'viem/accounts';
const c=defineChain({id:31337,name:'a',nativeCurrency:{name:'E',symbol:'E',decimals:18},rpcUrls:{default:{http:['$QA_RPC']}}});
const pub=createPublicClient({chain:c,transport:http()}),w=createWalletClient({account:privateKeyToAccount('$SENDER_KEY'),chain:c,transport:http()});
const A=n=>JSON.parse(fs.readFileSync(n+'.json'));
const dep=async(a,args)=>(await pub.waitForTransactionReceipt({hash:await w.deployContract({abi:a.abi,bytecode:a.bytecode,args})})).contractAddress;
const usdc=await dep(A('MockToken'),['USD Coin','USDC',6]),feed=await dep(A('KeeperFeedReader'),[w.account.address]);
await pub.waitForTransactionReceipt({hash:await w.writeContract({address:usdc,abi:A('MockToken').abi,functionName:'mint',args:['$VAULT',parseUnits('1000',6)]})});
fs.writeFileSync('$QV_HOME/core.json',JSON.stringify({reader:feed,keeper:w.account.address,coreAccount:'0x000000000000000000000000000000000000c0de',coreDeposit:'0x00000000000000000000000000000000000b21d6',maxOrderUsd:'500',maxSlippageBps:100,maxQuoteAge:30,maxOrdersPerWindow:10,window:3600,assets:[0,1]}));
fs.writeFileSync('$QV_HOME/usdc',usdc);"
USDC=$(cat "$QV_HOME/usdc")
expect "$(echo SIGN | node qv.mjs core "$QV_HOME/core.json")" 'key #1' 'HyperCore rules signed'
expect "$(echo SIGN | node qv.mjs send-to-core 200 --token "$USDC")" 'key #2' 'capital sent to HyperCore'
node qv.mjs backup-seed </dev/null >/dev/null
expect "$(echo SIGN | node qv.mjs recovery-prepare)" 'key #3' 'recovery prepared'
expect "$(node qv.mjs recovery-activate 2>&1 || true)" 'not due yet' 'recovery refused before 24 hours'
cast rpc --rpc-url $QA_RPC evm_increaseTime 90000 >/dev/null; cast rpc --rpc-url $QA_RPC evm_mine >/dev/null
expect "$(node qv.mjs recovery-activate)" 'recovery active' 'recovery activated after 24 hours'
expect "$(node qv.mjs adopt-backup)" 'now your seed' 'backup seed adopted'
expect "$(echo SIGN | node qv.mjs withdraw 0x00000000000000000000000000000000000a11ce 50 --token "$USDC")" 'key #1' 'backup seed signs a withdrawal'
expect "$(QV_PASSPHRASE='wrong passphrase value' node qv.mjs status 2>&1 || true)" 'wrong passphrase' 'wrong passphrase refused'
echo 'All owner CLI checks passed'
