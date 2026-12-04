// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {QuantumVault} from "../src/QuantumVault.sol";

contract Token is ERC20 {
    constructor() ERC20("Test USD", "TUSD") {}
    function mint(address to, uint256 a) external { _mint(to, a); }
}

contract Refuser {
    receive() external payable { revert("no"); }
}

/// Lamport keys derived the same way as the CLI: s[i][b] = keccak256(abi.encode(seed, index, i, b)).
library Lamport {
    function secret(bytes32 seed, uint256 index, uint256 i, uint256 b) internal pure returns (bytes32) {
        return keccak256(abi.encode(seed, index, i, b));
    }

    function publicKey(bytes32 seed, uint256 index) internal pure returns (bytes32) {
        bytes memory pk = new bytes(512 * 32);
        for (uint256 i; i < 256; ++i) {
            for (uint256 b; b < 2; ++b) {
                bytes32 p = keccak256(abi.encodePacked(secret(seed, index, i, b)));
                assembly { mstore(add(add(pk, 32), mul(add(mul(i, 2), b), 32)), p) }
            }
        }
        return keccak256(pk);
    }

    function sign(bytes32 seed, uint256 index, bytes32 digest)
        internal
        pure
        returns (bytes32[256] memory revealed, bytes32[256] memory complement)
    {
        uint256 d = uint256(digest);
        for (uint256 i; i < 256; ++i) {
            uint256 bit = (d >> (255 - i)) & 1;
            revealed[i] = secret(seed, index, i, bit);
            complement[i] = keccak256(abi.encodePacked(secret(seed, index, i, 1 - bit)));
        }
    }
}

contract QuantumVaultTest is Test {
    bytes32 constant SEED = keccak256("quantum perps test seed");
    QuantumVault vault;
    Token token;
    address alice = makeAddr("alice");

    function setUp() public {
        vault = new QuantumVault(Lamport.publicKey(SEED, 0));
        token = new Token();
        vm.deal(address(this), 100 ether);
        (bool ok,) = address(vault).call{value: 10 ether}("");
        assertTrue(ok);
        token.mint(address(vault), 1_000e6);
    }

    function _withdraw(uint256 index, address t, address to, uint256 amount) internal {
        bytes32 next = Lamport.publicKey(SEED, index + 1);
        bytes32 d = vault.withdrawDigest(t, to, amount, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, index, d);
        vault.withdraw(t, payable(to), amount, next, r, c);
    }

    function test_withdrawNative() public {
        _withdraw(0, address(0), alice, 3 ether);
        assertEq(alice.balance, 3 ether);
        assertEq(vault.nonce(), 1);
        assertEq(vault.pqKey(), Lamport.publicKey(SEED, 1));
    }

    function test_withdrawToken() public {
        _withdraw(0, address(token), alice, 250e6);
        assertEq(token.balanceOf(alice), 250e6);
    }

    function test_chainOfKeys() public {
        for (uint256 k; k < 5; ++k) _withdraw(k, address(0), alice, 1 ether);
        assertEq(alice.balance, 5 ether);
        assertEq(vault.nonce(), 5);
    }

    function test_anySenderCanRelay() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        vm.prank(makeAddr("random relayer"));
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
        assertEq(alice.balance, 1 ether);
    }

    function test_noSignatureNoFunds() public {
        bytes32[256] memory r;
        bytes32[256] memory c;
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, bytes32(uint256(1)), r, c);
    }

    function test_wrongSeedRefused() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(keccak256("attacker"), 0, d);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
    }

    function test_tamperedFieldsRefused() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        address mallory = makeAddr("mallory");
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(mallory), 1 ether, next, r, c); // other recipient
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 2 ether, next, r, c); // other amount
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(token), payable(alice), 1 ether, next, r, c); // other asset
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, bytes32(uint256(7)), r, c); // other next key
    }

    function test_replayRefused() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
        assertEq(alice.balance, 1 ether);
    }

    function test_otherVaultOrChainRefused() public {
        QuantumVault twin = new QuantumVault(Lamport.publicKey(SEED, 0));
        vm.deal(address(twin), 5 ether);
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        twin.withdraw(address(0), payable(alice), 1 ether, next, r, c);
        vm.chainId(999);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
    }

    function test_failedPayoutStillRotates() public {
        Refuser bad = new Refuser();
        _withdraw(0, address(0), address(bad), 1 ether);
        assertEq(address(vault).balance, 10 ether);
        assertEq(vault.pqKey(), Lamport.publicKey(SEED, 1), "used key must be retired");
        _withdraw(1, address(0), alice, 1 ether);
        assertEq(alice.balance, 1 ether);
    }

    function test_rotate() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, vault.rotateDigest(next));
        vault.rotate(next, r, c);
        assertEq(vault.pqKey(), next);
        _withdraw(1, address(0), alice, 1 ether);
    }

    function test_zeroNextKeyRefused() public {
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, bytes32(0));
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        vm.expectRevert(QuantumVault.ZeroKey.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, bytes32(0), r, c);
    }

    /// A signature for one message never authorizes another one: flipping any single
    /// revealed value or any complement value breaks it.
    function testFuzz_anySingleChangeBreaksSignature(uint8 pos, bool inRevealed, bytes32 junk) public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        if (inRevealed) {
            vm.assume(junk != r[pos]);
            r[pos] = junk;
        } else {
            vm.assume(junk != c[pos]);
            c[pos] = junk;
        }
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
    }

    /// The classic Lamport forgery needs two signatures under one key. The vault retires a
    /// key the moment it is used, so even a perfectly valid second signature under that key
    /// (for any other message) is refused.
    function testFuzz_usedKeyIsDead(uint64 a1, uint64 a2) public {
        vm.assume(a1 != a2);
        a1 = uint64(bound(a1, 1, 1 ether)); a2 = uint64(bound(a2, 1, 1 ether));
        vm.assume(a1 != a2);
        bytes32 next = Lamport.publicKey(SEED, 1);
        (bytes32[256] memory r1, bytes32[256] memory c1) = Lamport.sign(SEED, 0, vault.withdrawDigest(address(0), alice, a1, next));
        (bytes32[256] memory r2, bytes32[256] memory c2) = Lamport.sign(SEED, 0, vault.withdrawDigest(address(0), alice, a2, next));
        vault.withdraw(address(0), payable(alice), a1, next, r1, c1);
        vm.expectRevert(QuantumVault.BadSignature.selector);
        vault.withdraw(address(0), payable(alice), a2, next, r2, c2);
        assertEq(alice.balance, a1);
    }

    function test_gas() public {
        bytes32 next = Lamport.publicKey(SEED, 1);
        bytes32 d = vault.withdrawDigest(address(0), alice, 1 ether, next);
        (bytes32[256] memory r, bytes32[256] memory c) = Lamport.sign(SEED, 0, d);
        uint256 g = gasleft();
        vault.withdraw(address(0), payable(alice), 1 ether, next, r, c);
        emit log_named_uint("withdraw gas (execution only)", g - gasleft());
    }
}
