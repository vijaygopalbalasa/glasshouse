// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "forge-std/Test.sol";
import "../src/GlassPolicy.sol";

/// Stand-in for SaucerSwap V1's router: 1 HBAR (1e8 tinybar) buys 2 tokens (2e6 units, 6 decimals) minus nothing.
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

contract MockRouter {
    address public immutable WHBAR;
    MockToken public immutable token;
    constructor(address whbar, MockToken t) { WHBAR = whbar; token = t; }
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = amountIn;
        a[1] = path[0] == WHBAR ? amountIn * 2 / 100 : amountIn * 100 / 2; // tinybar -> units, units -> tinybar
    }
    function swapExactETHForTokens(uint256 minOut, address[] calldata path, address to, uint256) external payable returns (uint256[] memory a) {
        require(path[0] == WHBAR && path[1] == address(token), "path");
        uint256 out = msg.value * 2 / 100;
        require(out >= minOut, "slippage");
        token.mint(to, out);
        a = new uint256[](2); a[0] = msg.value; a[1] = out;
    }
    function swapExactTokensForETH(uint256 amountIn, uint256 minOut, address[] calldata path, address to, uint256) external returns (uint256[] memory a) {
        require(path[0] == address(token) && path[1] == WHBAR, "path");
        token.transferFrom(msg.sender, address(this), amountIn);
        uint256 out = amountIn * 100 / 2;
        require(out >= minOut, "slippage");
        (bool ok,) = to.call{value: out}("");
        require(ok, "pay");
        a = new uint256[](2); a[0] = amountIn; a[1] = out;
    }
    receive() external payable {}
}

contract GlassPolicyTest is Test {
    GlassPolicy p;
    MockRouter router;
    MockToken usdc;
    address owner = address(0xA11CE);
    address agent = address(0xA9E7);
    address whbar = address(0x3AD2);
    uint256 constant HBAR = 1e8; // tinybar

    function setUp() public {
        usdc = new MockToken();
        router = new MockRouter(whbar, usdc);
        vm.deal(address(router), 10_000 * HBAR);
        vm.prank(owner);
        p = new GlassPolicy(agent, address(router), whbar,
            GlassPolicy.Limits({ maxTrade: 50 * HBAR, dailyCap: 120 * HBAR, approvalAbove: 30 * HBAR }));
        vm.prank(owner);
        p.allowToken(address(usdc), true);
        vm.deal(address(p), 500 * HBAR);
    }

    function _buy(uint256 amt) internal returns (uint256 id, uint8 verdict) {
        vm.prank(agent);
        return p.buy(address(usdc), amt, 0, block.timestamp + 60, keccak256("reason"));
    }

    function test_buy_inside_limits_swaps_and_records() public {
        (, uint8 v) = _buy(20 * HBAR);
        assertEq(v, p.EXECUTED());
        assertEq(usdc.balanceOf(address(p)), 20 * HBAR * 2 / 100);
        assertEq(p.spentToday(), 20 * HBAR);
    }

    function test_refuses_over_per_trade_cap_and_records_why() public {
        vm.expectEmit(true, true, false, false);
        emit GlassPolicy.Decision(1, agent, p.KIND_BUY(), address(usdc), 60 * HBAR, 0, p.REFUSED(), p.RULE_MAX_TRADE(), keccak256("reason"));
        (, uint8 v) = _buy(60 * HBAR);
        assertEq(v, p.REFUSED());
        assertEq(usdc.balanceOf(address(p)), 0, "nothing swapped");
        assertEq(p.spentToday(), 0);
    }

    function test_refuses_over_daily_cap_counting_today_only() public {
        _buy(25 * HBAR); _buy(25 * HBAR); _buy(25 * HBAR); _buy(25 * HBAR); // 100
        (, uint8 v) = _buy(25 * HBAR); // 125 > 120
        assertEq(v, p.REFUSED());
        vm.warp(block.timestamp + 1 days);
        (, v) = _buy(25 * HBAR);
        assertEq(v, p.EXECUTED(), "a new UTC day starts at 0");
    }

    function test_large_trade_waits_for_the_owner_then_executes_on_approval() public {
        (uint256 id, uint8 v) = _buy(40 * HBAR);
        assertEq(v, p.HELD());
        assertEq(usdc.balanceOf(address(p)), 0);
        assertEq(p.spentToday(), 40 * HBAR, "held amount reserves the daily budget");
        vm.prank(owner);
        p.approve(id, 0);
        assertEq(usdc.balanceOf(address(p)), 40 * HBAR * 2 / 100);
        vm.expectRevert(GlassPolicy.NotPending.selector);
        vm.prank(owner); p.approve(id, 0);
    }

    function test_owner_can_reject_a_held_trade_and_its_budget_comes_back() public {
        (uint256 id,) = _buy(40 * HBAR);
        vm.prank(owner); p.reject(id);
        assertEq(p.spentToday(), 0);
    }

    function test_only_the_owner_approves_and_only_the_agent_trades() public {
        (uint256 id,) = _buy(40 * HBAR);
        vm.expectRevert(GlassPolicy.NotOwner.selector);
        vm.prank(agent); p.approve(id, 0);
        vm.expectRevert(GlassPolicy.NotAgent.selector);
        vm.prank(owner); p.buy(address(usdc), 1 * HBAR, 0, block.timestamp + 60, bytes32(0));
    }

    function test_token_not_on_the_allowlist_is_refused() public {
        MockToken other = new MockToken();
        vm.prank(agent);
        (, uint8 v) = p.buy(address(other), 1 * HBAR, 0, block.timestamp + 60, bytes32(0));
        assertEq(v, p.REFUSED());
    }

    function test_paused_refuses_buys_but_sells_back_to_hbar_still_pass() public {
        _buy(20 * HBAR);
        vm.prank(owner); p.setPaused(true);
        (, uint8 v) = _buy(1 * HBAR);
        assertEq(v, p.REFUSED());
        uint256 bal = usdc.balanceOf(address(p));
        vm.prank(agent);
        (, v) = p.sell(address(usdc), bal, 0, block.timestamp + 60, keccak256("exit"));
        assertEq(v, p.EXECUTED(), "an exit to HBAR is never trapped");
        assertEq(usdc.balanceOf(address(p)), 0);
    }

    function test_agent_cannot_withdraw_and_owner_can() public {
        vm.expectRevert(GlassPolicy.NotOwner.selector);
        vm.prank(agent); p.withdraw(payable(agent), 1 * HBAR);
        uint256 before = owner.balance;
        vm.prank(owner); p.withdraw(payable(owner), 1 * HBAR);
        assertEq(owner.balance, before + 1 * HBAR);
    }

    function test_limits_are_owner_only_and_validated() public {
        vm.expectRevert(GlassPolicy.NotOwner.selector);
        vm.prank(agent); p.setLimits(GlassPolicy.Limits({ maxTrade: 1, dailyCap: 1, approvalAbove: 1 }));
        vm.expectRevert(GlassPolicy.BadLimits.selector);
        vm.prank(owner); p.setLimits(GlassPolicy.Limits({ maxTrade: 10, dailyCap: 5, approvalAbove: 1 }));
    }

    function testFuzz_executed_spend_never_exceeds_the_daily_cap(uint8[12] calldata sizes) public {
        for (uint256 i; i < sizes.length; i++) {
            uint256 amt = (uint256(sizes[i]) % 60 + 1) * HBAR;
            _buy(amt);
            assertLe(p.spentToday(), 120 * HBAR);
        }
    }
}
