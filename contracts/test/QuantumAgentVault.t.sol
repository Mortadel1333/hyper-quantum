// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {QuantumAgentVault} from "../src/QuantumAgentVault.sol";
import {QuantumVault} from "../src/QuantumVault.sol";
import {MockToken, MockV2Router} from "../src/mocks/MockDex.sol";
import {Lamport} from "./QuantumVault.t.sol";

contract QuantumAgentVaultTest is Test {
    bytes32 constant SEED = keccak256("quantum agent test seed");
    QuantumAgentVault vault;
    MockToken whype;
    MockToken usd;
    MockToken other;
    MockV2Router dex;
    address agent = makeAddr("agent");
    address thief = makeAddr("thief");
    uint256 idx;

    function setUp() public {
        vault = new QuantumAgentVault(Lamport.publicKey(SEED, 0));
        whype = new MockToken("Wrapped HYPE", "WHYPE", 18);
        usd = new MockToken("Test USD", "TUSD", 6);
        other = new MockToken("Other", "OTH", 18);
        dex = new MockV2Router();
        whype.mint(address(dex), 10_000e18);
        usd.mint(address(dex), 300_000e6); // 1 WHYPE = 30 TUSD
        other.mint(address(dex), 10_000e18);
        whype.mint(address(vault), 100e18);
        usd.mint(address(vault), 3_000e6);
        vm.warp(1_800_000_000);
    }

    function _policy(address a) internal view returns (QuantumAgentVault.Policy memory p) {
        p.agent = a;
        p.router = address(dex);
        p.pairs = new QuantumAgentVault.Pair[](2);
        p.pairs[0] = QuantumAgentVault.Pair(address(whype), address(usd));
        p.pairs[1] = QuantumAgentVault.Pair(address(usd), address(whype));
        p.limits = new QuantumAgentVault.Limit[](2);
        p.limits[0] = QuantumAgentVault.Limit(address(whype), 5e18, 12e18);
        p.limits[1] = QuantumAgentVault.Limit(address(usd), 150e6, 400e6);
    }

    function _setPolicy(QuantumAgentVault.Policy memory p) internal {
        bytes32 next = Lamport.publicKey(SEED, idx + 1);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, idx, this.digestOf(p, next));
        vault.setPolicy(p, next, r, c);
        idx++;
    }

    function digestOf(QuantumAgentVault.Policy calldata p, bytes32 next) external view returns (bytes32) {
        return vault.policyDigest(p, next);
    }

    function test_agentTradesWithinRulesAndOutputStaysInVault() public {
        _setPolicy(_policy(agent));
        uint256 usdBefore = usd.balanceOf(address(vault));
        vm.prank(agent);
        uint256 out = vault.agentSwap(address(whype), address(usd), 5e18, 1);
        assertGt(out, 140e6);
        assertEq(usd.balanceOf(address(vault)), usdBefore + out);
        assertEq(whype.balanceOf(address(vault)), 95e18);
        assertEq(usd.balanceOf(agent), 0);
        assertEq(whype.allowance(address(vault), address(dex)), 0);
        vm.prank(agent);
        vault.agentSwap(address(usd), address(whype), 100e6, 1);
    }

    function test_onlyAgent() public {
        _setPolicy(_policy(agent));
        vm.prank(thief);
        vm.expectRevert(QuantumAgentVault.NotAgent.selector);
        vault.agentSwap(address(whype), address(usd), 1e18, 0);
    }

    function test_noAgentByDefault() public {
        vm.prank(address(0));
        vm.expectRevert(QuantumAgentVault.NotAgent.selector);
        vault.agentSwap(address(whype), address(usd), 1e18, 0);
    }

    function test_pairMustBeAllowed() public {
        _setPolicy(_policy(agent));
        vm.prank(agent);
        vm.expectRevert(QuantumAgentVault.PairNotAllowed.selector);
        vault.agentSwap(address(whype), address(other), 1e18, 0);
    }

    function test_perTradeLimit() public {
        _setPolicy(_policy(agent));
        vm.prank(agent);
        vm.expectRevert(QuantumAgentVault.OverTradeLimit.selector);
        vault.agentSwap(address(whype), address(usd), 5e18 + 1, 0);
    }

    function test_dailyCapThenNextDay() public {
        _setPolicy(_policy(agent));
        vm.startPrank(agent);
        vault.agentSwap(address(whype), address(usd), 5e18, 0);
        vault.agentSwap(address(whype), address(usd), 5e18, 0);
        vm.expectRevert(QuantumAgentVault.OverDailyCap.selector);
        vault.agentSwap(address(whype), address(usd), 5e18, 0);
        vault.agentSwap(address(whype), address(usd), 2e18, 0); // exactly at the cap
        vm.warp(block.timestamp + 1 days);
        vault.agentSwap(address(whype), address(usd), 5e18, 0);
        vm.stopPrank();
    }

    function test_slippageGuard() public {
        _setPolicy(_policy(agent));
        vm.prank(agent);
        vm.expectRevert();
        vault.agentSwap(address(whype), address(usd), 1e18, 1_000e6);
    }

    function test_agentKeyCannotWithdraw() public {
        _setPolicy(_policy(agent));
        // the agent's key is useless against the Lamport-gated functions
        bytes32[256] memory junk;
        vm.prank(agent);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(whype), payable(agent), 1e18, bytes32(uint256(1)), junk, junk);
    }

    function test_ownerRevokesAgentPostQuantum() public {
        _setPolicy(_policy(agent));
        QuantumAgentVault.Policy memory off = _policy(address(0));
        _setPolicy(off);
        assertEq(vault.agent(), address(0));
        vm.prank(agent);
        vm.expectRevert(QuantumAgentVault.NotAgent.selector);
        vault.agentSwap(address(whype), address(usd), 1e18, 0);
    }

    function test_newPolicyDropsOldPairs() public {
        _setPolicy(_policy(agent));
        QuantumAgentVault.Policy memory p = _policy(agent);
        p.pairs = new QuantumAgentVault.Pair[](1);
        p.pairs[0] = QuantumAgentVault.Pair(address(usd), address(whype));
        _setPolicy(p);
        assertFalse(vault.pairAllowed(address(whype), address(usd)));
        assertTrue(vault.pairAllowed(address(usd), address(whype)));
        vm.prank(agent);
        vm.expectRevert(QuantumAgentVault.PairNotAllowed.selector);
        vault.agentSwap(address(whype), address(usd), 1e18, 0);
    }

    function test_policyNeedsTheRightKey() public {
        QuantumAgentVault.Policy memory p = _policy(thief);
        bytes32 next = Lamport.publicKey(SEED, 1);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(keccak256("wrong seed"), 0, this.digestOf(p, next));
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.setPolicy(p, next, r, c);
    }

    function test_signedPolicyCannotBeAltered() public {
        QuantumAgentVault.Policy memory p = _policy(agent);
        bytes32 next = Lamport.publicKey(SEED, 1);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, this.digestOf(p, next));
        p.agent = thief; // a relayer swaps in its own agent
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.setPolicy(p, next, r, c);
    }

    function test_ownerStillWithdrawsAndKeysRotate() public {
        _setPolicy(_policy(agent));
        bytes32 next = Lamport.publicKey(SEED, 2);
        bytes32 d = vault.withdrawDigest(address(whype), thief, 1e18, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 1, d);
        vault.withdraw(address(whype), payable(thief), 1e18, next, r, c);
        assertEq(whype.balanceOf(thief), 1e18);
        assertEq(vault.nonce(), 2);
    }

    function testFuzz_agentNeverMovesTokensOut(uint96 a, bool dir) public {
        _setPolicy(_policy(agent));
        (address tin, address tout, uint256 amt) = dir ? (address(whype), address(usd), bound(a, 1, 5e18)) : (address(usd), address(whype), bound(a, 1, 150e6));
        uint256 valueBefore = whype.balanceOf(address(vault)) + usd.balanceOf(address(vault));
        vm.prank(agent);
        try vault.agentSwap(tin, tout, amt, 0) {} catch {}
        assertEq(whype.balanceOf(agent) + usd.balanceOf(agent), 0);
        assertTrue(whype.balanceOf(address(vault)) + usd.balanceOf(address(vault)) > 0 && valueBefore > 0);
    }
}
