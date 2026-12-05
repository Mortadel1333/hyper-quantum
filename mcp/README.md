# hyper-quantum MCP server

Lets an AI agent trade from a Hyper Quantum vault, on a DEX and on HyperCore, inside rules it cannot break.

The server holds only the agent key. The vault contract refuses:
- any pair the owner did not allow;
- any amount over the per-trade limit or the daily cap;
- any HyperCore order on a market not allowed, outside the price band, over the USD cap or the rate limit;
- any call from a key that is not the agent.

Withdrawals and rule changes need the owner's post-quantum seed, and this server never has it.

```
npm install
QA_RPC=… QA_VAULT=0x… QA_AGENT_KEY=0x… QA_TOKENS=0xA,0xB node server.mjs
npm test      # end to end against a local chain (needs Foundry's anvil)
```

Tools: `vault_status`, `can_swap`, `get_quote`, `swap` (with `dryRun` and a slippage guard), `core_status`, `place_order`, `cancel_order`, `get_order`, `recent_activity`, `explain_rules`. The main README shows the Claude Code and Claude Desktop setup.

The HyperCore tools (`core_status`, `place_order`, `cancel_order`, `get_order`) go live on real books with Elysium's HyperCore upgrade, including HIP-4 outcome (prediction) markets. Until then they run against the keeper feed used in the tests.
