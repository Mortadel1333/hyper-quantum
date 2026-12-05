# Hyper Quantum

Post-quantum vaults for trading agents, on a DEX and on HyperCore order books. Your agent trades, and only your seed can withdraw.

[![ci](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)

**Site** [hyperquantum.fun](https://www.hyperquantum.fun) · **X** [@0xHyperQuantum](https://x.com/0xHyperQuantum) · **Token** `$HYQ` on Elysium, official contract `0x40f8AA90E50647F315749C14a9C19a6E8f3AA7f3`. Any other contract using our name is not ours.

You give a trading agent (a bot, or an AI through MCP) its own key and a vault to trade from. The vault's contract enforces your rules on every trade:

- **The agent's key** is an ordinary ECDSA key. It can call `agentSwap`, and `submitOrder` / `cancelOrder` for HyperCore. Each swap must:
  - use a pair you allowed;
  - go through the DEX router you chose;
  - stay under your per-trade and per-day limits;
  - pay its output back into the vault.

  Each HyperCore order must be on a market you allowed, priced inside your band around a fresh mid, under your USD size cap (reduce-only orders excepted) and your rate limit. The vault refuses it before it exists.
- **Your seed** derives one-time Lamport keys over keccak256, a hash-based scheme with no elliptic curve to break. Only those keys can withdraw, change the agent's rules, move capital to HyperCore, or cut the agent off. Each signed action retires the key that signed it.
- **Your seed file** is encrypted with your passphrase (PBKDF2-SHA256, 600,000 rounds, AES-256-GCM). The CLI and the web terminal read the same file.
- **A backup seed** can take over after a 24-hour delay if you lose the main one. The main key can cancel it during that delay.

If the agent's key leaks, or a quantum computer breaks it, the worst outcome is bad trades inside today's limit. No token can leave the vault.

```
repo
├── contracts/   QuantumVault, QuantumAgentVault, HyperQuantumVault, tests (Foundry)
├── cli/         owner CLI (qv.mjs), trading agent (agent.mjs), local demo
└── mcp/         MCP server: lets an AI agent trade from the vault
```

## Try it locally (2 minutes)

This needs Node 20+ and Foundry (`anvil`). Nothing to configure.

```
cd cli && npm install && npm run demo:agent     # Windows: demo-agent.bat
cd mcp && npm install && npm test
```

**The agent demo** starts a local chain and deploys test tokens, a test DEX and a vault. You sign the agent's rules with a post-quantum signature, and the agent trades while the market moves. Next, the agent's key is "broken". The attacker tries four things and every one is refused:
- withdraw: `BadSignature`;
- swap into his own coin: `PairNotAllowed`;
- dump everything at once: `OverTradeLimit`;
- plug in his own agent: `BadSignature`.

Finally, you cut the agent off and withdraw.

**The MCP test** connects a real MCP client to the server and runs 13 checks: quotes, swaps, refusals outside the rules, and refusal once the owner has cut the agent off.

## Give an AI agent a vault (MCP)

`mcp/server.mjs` is a stdio MCP server. It holds the **agent key only**, never your seed, so the AI it serves can trade inside your rules and nothing more.

| Tool | What it does |
| --- | --- |
| `vault_status` | Agent, router, balances, per-trade limit, daily cap, and what is left today |
| `can_swap` | Checks a swap against the rules without sending it, and names the rule that blocks it |
| `get_quote` | Router quote and implied price |
| `swap` | `agentSwap` with a slippage guard and `dryRun`. The output lands in the vault |
| `core_status` | HyperCore account, size cap, price band, rate limit, and the quote the vault sees |
| `place_order` | HyperCore limit order through `submitOrder`, checked by the vault, with `dryRun` |
| `cancel_order` | Cancels a HyperCore order |
| `get_order` | Status, fill size and average price of an order |
| `recent_activity` | Agent swaps, rule changes, withdrawals |
| `explain_rules` | The security model in plain words |

Claude Code:

```
claude mcp add hyper-quantum \
  -e QA_RPC=https://your-rpc -e QA_VAULT=0xYourVault -e QA_AGENT_KEY=0xAgentKey \
  -e QA_TOKENS=0xTokenA,0xTokenB -- node /path/to/repo/mcp/server.mjs
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "hyper-quantum": {
      "command": "node",
      "args": ["/path/to/repo/mcp/server.mjs"],
      "env": {
        "QA_RPC": "https://your-rpc",
        "QA_VAULT": "0xYourVault",
        "QA_AGENT_KEY": "0xAgentKey",
        "QA_TOKENS": "0xTokenA,0xTokenB"
      }
    }
  }
}
```

Without `QA_AGENT_KEY` the server is read-only. `QA_MAX_SLIPPAGE_BPS` (default 300) caps the slippage the AI may ask for.

### MCP: HyperCore order tools

The MCP server already ships the HyperCore tools, tested end to end against a local chain:

| Tool | What the AI can do |
| --- | --- |
| `core_status` | Read the HyperCore rules (markets, USD cap, price band, rate limit) and the quote the vault sees |
| `place_order` | Place a limit order; the vault checks it on-chain before it exists (`dryRun` to check only) |
| `cancel_order` | Cancel an open order |
| `get_order` | Follow an order: pending, filled, cancelled, rejected, with fill size and price |

They work on real HyperCore books once Elysium's HyperCore upgrade is live and its official interface is wired in. Until then they run against the keeper feed used in tests.

### HIP-4 outcome markets (prediction markets)

Hyperliquid's HIP-4 outcome contracts trade on the same HyperCore order books as spot and perps, priced as a probability between 0 and 1. The vault's order checks apply to them as they are: the owner signs which outcome markets the agent may trade, the price band around the mid, the USD cap (price × size) and the rate limit. An agent can then trade prediction markets through the same MCP tools (`core_status`, `place_order`, `cancel_order`, `get_order`) and can never withdraw.

Status: supported in the vault's design and tests; live on real HIP-4 markets once Elysium's HyperCore upgrade is out and outcome markets are confirmed reachable from Elysium contracts.

## Roadmap

- **Live**: the vault (agent trades, seed withdraws), encrypted seed, 24-hour recovery, owner CLI, MCP server, web terminal, Verify page.
- **Next**: HyperCore orders on real books, including HIP-4 outcome (prediction) markets, the day the Elysium upgrade ships, small amounts first.
- **Then**: an independent audit, more markets, agent templates.

## Use it for real

```
cd cli
node qv.mjs keygen                  # your seed, encrypted, in .quantum/state.json. Back it up offline.
node qv.mjs deploy                  # deploy your HyperQuantumVault (set QA_RPC to your chain's RPC)
node qv.mjs backup-seed             # a second seed, in .quantum/backup.json. Store it somewhere else.
node qv.mjs recovery-prepare        # the backup can take over 24 h from now; recovery-cancel stops it
node qv.mjs policy policy.json      # plug the agent in under signed rules (see policy.example.json)
node qv.mjs core core.json          # its HyperCore rules (see core.example.json)
node qv.mjs send-to-core 500 --token 0x…   # move capital to the HyperCore account
AGENT_KEY=0x… VAULT=0x… BASE=0x… QUOTE=0x… node agent.mjs    # a ready-made rebalancing agent
node qv.mjs agent-off               # cut it off
node qv.mjs withdraw <to> <amount> [--token <address>]
```

Lost the main seed? From any wallet, after the delay: `node qv.mjs recovery-activate`, then `node qv.mjs adopt-backup` with the backup file in place. `node qv.mjs encrypt` converts an older plain seed file.

`agent.mjs` keeps a 50/50 mix of two tokens: it sells what went up and buys what went down. You can replace it with your own bot, or with an AI through MCP. The rules still hold, because the contract enforces them, not the bot.

## How the signature works

One seed gives a chain of keys. Key `n` is made of 512 secrets, `s[i][b] = keccak256(seed, n, i, b)`. The vault stores only one hash of all their hashes. To act, you take the 256 bits of the action's digest and reveal one secret per bit. The vault rebuilds the key from the revealed secrets, accepts only if it matches, then switches to key `n+1` in the same transaction. If a single bit of the action changes, the rebuilt key changes, and the vault answers `BadSignature`.

## What it doesn't cover

- A bad strategy can still lose money inside your limits.
- The router must use the Uniswap V2 interface. Check the router address on your chain yourself.
- Funds outside the vault, the chain's own ECDSA, and any token you hold are not protected.
- HyperCore orders are emitted by the vault and placed by a keeper you name; quotes come from the reader you name. Both must be checked against the chain's official HyperCore interface before you fund anything. Capital sent to HyperCore is under that account's security, not the vault's.
- Whoever holds the backup seed can take over after the delay if you do not cancel. Keep it as safe as the main one.
- The contracts are not audited. Start small.

MIT licensed.
