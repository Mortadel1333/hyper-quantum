// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HyperQuantumVault} from "../src/HyperQuantumVault.sol";
import {QuantumAgentVault} from "../src/QuantumAgentVault.sol";
import {QuantumVault} from "../src/QuantumVault.sol";
import {KeeperFeedReader} from "../src/KeeperFeedReader.sol";
import {MockToken, MockV2Router} from "../src/mocks/MockDex.sol";
import {Lamport} from "./QuantumVault.t.sol";

contract HyperQuantumVaultTest is Test {
    bytes32 constant SEED = keccak256("hyper quantum seed");
    bytes32 constant BACKUP = keccak256("hyper quantum backup seed");
    HyperQuantumVault vault;
    KeeperFeedReader feed;
    MockToken usdc;
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    address core = makeAddr("coreAccount");
    address bridge = makeAddr("coreDeposit");
    address thief = makeAddr("thief");
    uint32 constant BTC = 0;
    uint32 constant ETH = 1;
    uint256 idx;
    bytes32 seed = SEED;

    function setUp() public {
        vm.warp(1_800_000_000);
        vault = new HyperQuantumVault(Lamport.publicKey(SEED, 0));
        feed = new KeeperFeedReader(keeper);
        usdc = new MockToken("USD Coin", "USDC", 6);
        usdc.mint(address(vault), 10_000e6);
        _post(BTC, 100_000e8, 100_010e8);
    }

    // ------------------------------------------------ helpers

    function _post(uint32 a, uint64 bid, uint64 ask) internal {
        uint32[] memory as_ = new uint32[](1); as_[0] = a;
        uint64[] memory b = new uint64[](1); b[0] = bid;
        uint64[] memory k = new uint64[](1); k[0] = ask;
        vm.prank(keeper);
        feed.postQuotes(as_, b, k, uint64(block.timestamp));
    }

    function _next() internal view returns (bytes32) { return Lamport.publicKey(seed, idx + 1); }

    function _sig(bytes32 d) internal view returns (bytes32[256] memory r, bytes32[256] memory c) { (r, c) = Lamport.sign(seed, idx, d); }

    function corePolicyOf(HyperQuantumVault.CorePolicy calldata p, bytes32 n) external view returns (bytes32) { return vault.corePolicyDigest(p, n); }
    function policyOf(QuantumAgentVault.Policy calldata p, bytes32 n) external view returns (bytes32) { return vault.policyDigest(p, n); }

    function _core() internal view returns (HyperQuantumVault.CorePolicy memory p) {
        p.reader = address(feed); p.keeper = keeper; p.coreAccount = core; p.coreDeposit = bridge;
        p.maxOrderUsd = 5_000e6; p.maxSlippageBps = 100; p.maxQuoteAge = 30; p.maxOrdersPerWindow = 3; p.window = 60;
        p.assets = new uint32[](1); p.assets[0] = BTC;
    }

    function _setup() internal {
        QuantumAgentVault.Policy memory pol;
        pol.agent = agent;
        bytes32 n = _next();
        (bytes32[256] memory r, bytes32[256] memory c) = _sig(this.policyOf(pol, n));
        vault.setPolicy(pol, n, r, c); idx++;
        HyperQuantumVault.CorePolicy memory p = _core();
        n = _next();
        (r, c) = _sig(this.corePolicyOf(p, n));
        vault.setCorePolicy(p, n, r, c); idx++;
    }

    function _order(uint64 px, uint64 sz, bool reduce) internal returns (uint256) {
        vm.prank(agent);
        return vault.submitOrder(BTC, true, px, sz, reduce, HyperQuantumVault.Tif.Gtc);
    }

    // ------------------------------------------------ orders

    function test_agentPlacesAnOrderInsideTheRules() public {
        _setup();
        vm.expectEmit(true, true, true, true);
        emit HyperQuantumVault.OrderIntent(1, core, BTC, true, 100_005e8, 0.04e8, false, HyperQuantumVault.Tif.Gtc);
        uint256 id = _order(100_005e8, 0.04e8, false); // about 4,000 USD
        assertEq(id, 1);
    }

    function test_marketNotAllowed() public {
        _setup();
        _post(ETH, 3_000e8, 3_001e8);
        vm.prank(agent);
        vm.expectRevert(HyperQuantumVault.AssetNotAllowed.selector);
        vault.submitOrder(ETH, true, 3_000e8, 1e8, false, HyperQuantumVault.Tif.Gtc);
    }

    function test_priceOutsideTheBand() public {
        _setup();
        vm.expectRevert(HyperQuantumVault.PriceOutOfBand.selector);
        _order(102_000e8, 0.01e8, false); // 2% above the mid, band is 1%
    }

    function test_staleQuote() public {
        _setup();
        vm.warp(block.timestamp + 31);
        vm.expectRevert(HyperQuantumVault.StaleQuote.selector);
        _order(100_005e8, 0.01e8, false);
    }

    function test_orderTooLargeButReduceOnlyPasses() public {
        _setup();
        vm.expectRevert(HyperQuantumVault.OrderTooLarge.selector);
        _order(100_005e8, 0.1e8, false); // about 10,000 USD
        _order(100_005e8, 0.1e8, true);  // closing a position is always allowed
    }

    function test_rateLimit() public {
        _setup();
        _order(100_005e8, 0.01e8, false); _order(100_005e8, 0.01e8, false); _order(100_005e8, 0.01e8, false);
        vm.expectRevert(HyperQuantumVault.RateLimited.selector);
        _order(100_005e8, 0.01e8, false);
        vm.warp(block.timestamp + 60);
        _post(BTC, 100_000e8, 100_010e8);
        _order(100_005e8, 0.01e8, false);
    }

    function test_onlyAgentOrders_andCutOffStopsIt() public {
        _setup();
        vm.prank(thief);
        vm.expectRevert(QuantumAgentVault.NotAgent.selector);
        vault.submitOrder(BTC, true, 100_005e8, 0.01e8, false, HyperQuantumVault.Tif.Gtc);
        QuantumAgentVault.Policy memory off;
        bytes32 n = _next();
        (bytes32[256] memory r, bytes32[256] memory c) = _sig(this.policyOf(off, n));
        vault.setPolicy(off, n, r, c); idx++;
        vm.prank(agent);
        vm.expectRevert(QuantumAgentVault.NotAgent.selector);
        vault.submitOrder(BTC, true, 100_005e8, 0.01e8, false, HyperQuantumVault.Tif.Gtc);
    }

    function test_keeperReportsOnce() public {
        _setup();
        uint256 id = _order(100_005e8, 0.01e8, false);
        vm.prank(thief);
        vm.expectRevert(HyperQuantumVault.NotKeeper.selector);
        vault.reportResult(id, HyperQuantumVault.Status.Filled, 0.01e8, 100_004e8);
        vm.prank(keeper);
        vault.reportResult(id, HyperQuantumVault.Status.Filled, 0.01e8, 100_004e8);
        vm.prank(keeper);
        vm.expectRevert(HyperQuantumVault.AlreadyFinal.selector);
        vault.reportResult(id, HyperQuantumVault.Status.Cancelled, 0, 0);
    }

    // ------------------------------------------------ capital to HyperCore

    function test_sendToCoreNeedsTheSeed() public {
        _setup();
        bytes32 n = _next();
        bytes32 d = vault.sendToCoreDigest(address(usdc), 2_000e6, n);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(keccak256("agent guess"), 0, d);
        vm.prank(agent);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.sendToCore(address(usdc), 2_000e6, n, r, c);
        (r, c) = _sig(d);
        vault.sendToCore(address(usdc), 2_000e6, n, r, c); idx++;
        assertEq(usdc.balanceOf(bridge), 2_000e6);
    }

    function test_corePolicyCannotBeSwapped() public {
        HyperQuantumVault.CorePolicy memory p = _core();
        bytes32 n = _next();
        (bytes32[256] memory r, bytes32[256] memory c) = _sig(this.corePolicyOf(p, n));
        p.coreDeposit = thief; // a relayer redirects the bridge
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.setCorePolicy(p, n, r, c);
    }

    // ------------------------------------------------ recovery

    function test_recoveryAfter24h_thenBackupSeedRules() public {
        bytes32 n = _next();
        bytes32 successor = Lamport.publicKey(BACKUP, 0);
        (bytes32[256] memory r, bytes32[256] memory c) = _sig(vault.prepareRecoveryDigest(successor, n));
        vault.prepareRecovery(successor, n, r, c); idx++;
        vm.expectRevert(HyperQuantumVault.RecoveryNotDue.selector);
        vault.activateRecovery();
        vm.warp(block.timestamp + 24 hours);
        vm.prank(thief); // anyone can trigger it once due
        vault.activateRecovery();
        assertEq(vault.pqKey(), successor);
        assertEq(vault.keyBase(), 1);
        // the old seed is dead
        bytes32 nOld = Lamport.publicKey(SEED, 2);
        bytes32 d = vault.withdrawDigest(address(usdc), thief, 1e6, nOld);
        (r, c) = Lamport.sign(SEED, 1, d);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(usdc), payable(thief), 1e6, nOld, r, c);
        // the backup seed signs key #(nonce - keyBase) = #0
        address me = makeAddr("me");
        bytes32 nNew = Lamport.publicKey(BACKUP, 1);
        d = vault.withdrawDigest(address(usdc), me, 1_000e6, nNew);
        (r, c) = Lamport.sign(BACKUP, 0, d);
        vault.withdraw(address(usdc), payable(me), 1_000e6, nNew, r, c);
        assertEq(usdc.balanceOf(me), 1_000e6);
    }

    function test_currentKeyCancelsRecovery() public {
        bytes32 n = _next();
        bytes32 successor = Lamport.publicKey(BACKUP, 0);
        (bytes32[256] memory r, bytes32[256] memory c) = _sig(vault.prepareRecoveryDigest(successor, n));
        vault.prepareRecovery(successor, n, r, c); idx++;
        n = _next();
        (r, c) = _sig(vault.cancelRecoveryDigest(n));
        vault.cancelRecovery(n, r, c); idx++;
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(HyperQuantumVault.NoRecovery.selector);
        vault.activateRecovery();
    }

    function test_noRecoveryWithoutTheSeed() public {
        bytes32 n = _next();
        bytes32 attackerKey = Lamport.publicKey(keccak256("attacker"), 0);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(keccak256("attacker"), 0, vault.prepareRecoveryDigest(attackerKey, n));
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.prepareRecovery(attackerKey, n, r, c);
    }

    function testFuzz_agentCannotPriceOutsideBand(uint64 px) public {
        _setup();
        px = uint64(bound(px, 1, 200_000e8));
        uint256 mid = (100_000e8 + 100_010e8) / 2;
        uint256 band = mid / 100;
        vm.prank(agent);
        if (px > mid + band || uint256(px) + band < mid) {
            vm.expectRevert(HyperQuantumVault.PriceOutOfBand.selector);
            vault.submitOrder(BTC, true, px, 1, true, HyperQuantumVault.Tif.Gtc);
        } else {
            vault.submitOrder(BTC, true, px, 1, true, HyperQuantumVault.Tif.Gtc);
        }
    }
}
