// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IRouterV1 {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external payable returns (uint256[] memory);
    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external returns (uint256[] memory);
}

interface IERC20Min {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title GlassPolicy
/// @notice An AI agent's trading account on Hedera with its owner's limits enforced on chain. The agent can buy allowed
///         tokens with HBAR and sell them back through SaucerSwap V1, and nothing else: it cannot withdraw, change the
///         limits or approve its own large trades. Every call, executed, held or refused, emits a Decision with the rule
///         that decided it and a hash of the agent's written reason (the full reason is on the agent's HCS topic).
///         Amounts are valued in tinybar (1 HBAR = 1e8), the unit msg.value and balances use on Hedera.
contract GlassPolicy {
    struct Limits {
        uint256 maxTrade;      // largest single trade, tinybar
        uint256 dailyCap;      // total per UTC day, tinybar (held trades reserve it)
        uint256 approvalAbove; // trades above this wait for the owner
    }
    struct Pending {
        uint8 kind;
        address token;
        uint256 amountIn;
        uint256 value;
        uint256 day;
        bytes32 reason;
        bool open;
    }

    uint8 public constant KIND_BUY = 1;
    uint8 public constant KIND_SELL = 2;
    uint8 public constant EXECUTED = 1;
    uint8 public constant HELD = 2;
    uint8 public constant REFUSED = 3;
    uint8 public constant RULE_NONE = 0;
    uint8 public constant RULE_PAUSED = 1;
    uint8 public constant RULE_TOKEN = 2;
    uint8 public constant RULE_MAX_TRADE = 3;
    uint8 public constant RULE_DAILY_CAP = 4;
    uint8 public constant RULE_APPROVAL = 5;

    address public immutable owner;
    address public immutable router;
    address public immutable whbar;
    address public agent;
    Limits public limits;
    bool public paused;
    mapping(address => bool) public allowedToken;
    uint256 public day;
    uint256 public spent; // tinybar spent or reserved on `day`
    uint256 public nextId = 1;
    mapping(uint256 => Pending) public pending;

    event Decision(uint256 indexed id, address indexed agent, uint8 kind, address token, uint256 amountIn, uint256 amountOut,
        uint8 verdict, uint8 rule, bytes32 reason);
    event Approved(uint256 indexed id, uint256 amountOut);
    event Rejected(uint256 indexed id);
    event LimitsSet(uint256 maxTrade, uint256 dailyCap, uint256 approvalAbove);
    event Paused(bool paused);
    event AgentSet(address agent);
    event TokenAllowed(address token, bool allowed);

    error NotOwner();
    error NotAgent();
    error NotPending();
    error BadLimits();
    error PayFailed();

    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyAgent() { if (msg.sender != agent) revert NotAgent(); _; }

    constructor(address agent_, address router_, address whbar_, Limits memory limits_) {
        owner = msg.sender;
        agent = agent_;
        router = router_;
        whbar = whbar_;
        _setLimits(limits_);
        emit AgentSet(agent_);
    }

    receive() external payable {}

    // ---------- agent ----------

    /// @notice Buy `token` with `amountIn` tinybar of this account's HBAR.
    function buy(address token, uint256 amountIn, uint256 minOut, uint256 deadline, bytes32 reason)
        external onlyAgent returns (uint256 id, uint8 verdict)
    {
        id = nextId++;
        uint8 rule = paused ? RULE_PAUSED : !allowedToken[token] ? RULE_TOKEN : RULE_NONE;
        if (rule == RULE_NONE) rule = _budget(amountIn);
        if (rule != RULE_NONE) return _refuse(id, KIND_BUY, token, amountIn, rule, reason);
        if (amountIn > limits.approvalAbove) return _hold(id, KIND_BUY, token, amountIn, amountIn, reason);
        uint256 out = _swapBuy(token, amountIn, minOut, deadline);
        emit Decision(id, msg.sender, KIND_BUY, token, amountIn, out, EXECUTED, RULE_NONE, reason);
        return (id, EXECUTED);
    }

    /// @notice Sell `amountIn` units of `token` back to HBAR. A sale back to HBAR only reduces risk, so it passes while
    ///         paused and is not counted against the caps; the token must still be on the allowlist.
    function sell(address token, uint256 amountIn, uint256 minOut, uint256 deadline, bytes32 reason)
        external onlyAgent returns (uint256 id, uint8 verdict)
    {
        id = nextId++;
        if (!allowedToken[token]) return _refuse(id, KIND_SELL, token, amountIn, RULE_TOKEN, reason);
        uint256 out = _swapSell(token, amountIn, minOut, deadline);
        emit Decision(id, msg.sender, KIND_SELL, token, amountIn, out, EXECUTED, RULE_NONE, reason);
        return (id, EXECUTED);
    }

    // ---------- owner ----------

    function approve(uint256 id, uint256 minOut) external onlyOwner {
        Pending storage q = pending[id];
        if (!q.open) revert NotPending();
        q.open = false;
        uint256 out = _swapBuy(q.token, q.amountIn, minOut, block.timestamp + 300);
        emit Approved(id, out);
    }

    function reject(uint256 id) external onlyOwner {
        Pending storage q = pending[id];
        if (!q.open) revert NotPending();
        q.open = false;
        if (q.day == day) spent -= q.value;
        emit Rejected(id);
    }

    function setLimits(Limits calldata l) external onlyOwner { _setLimits(l); }
    function setPaused(bool p) external onlyOwner { paused = p; emit Paused(p); }
    function setAgent(address a) external onlyOwner { agent = a; emit AgentSet(a); }
    function allowToken(address token, bool allowed) external onlyOwner { allowedToken[token] = allowed; emit TokenAllowed(token, allowed); }

    function withdraw(address payable to, uint256 amount) external onlyOwner {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    /// @notice Hedera only: associate this contract with an HTS token through the HTS system contract (0x167), so it can
    ///         hold the token. Returns the HTS response code (22 = SUCCESS).
    function associate(address token) external onlyOwner returns (int64 code) {
        (bool ok, bytes memory r) = address(0x167).call(abi.encodeWithSignature("associateToken(address,address)", address(this), token));
        code = ok && r.length >= 32 ? abi.decode(r, (int64)) : int64(-1);
    }

    // ---------- views ----------

    function spentToday() external view returns (uint256) { return day == _today() ? spent : 0; }

    // ---------- internals ----------

    function _today() internal view returns (uint256) { return block.timestamp / 1 days; }

    /// Checks the per-trade and daily caps; on success reserves the amount in today's budget.
    function _budget(uint256 value) internal returns (uint8) {
        if (value > limits.maxTrade) return RULE_MAX_TRADE;
        uint256 t = _today();
        if (day != t) { day = t; spent = 0; }
        if (spent + value > limits.dailyCap) return RULE_DAILY_CAP;
        spent += value;
        return RULE_NONE;
    }

    function _refuse(uint256 id, uint8 kind, address token, uint256 amountIn, uint8 rule, bytes32 reason)
        internal returns (uint256, uint8)
    {
        emit Decision(id, msg.sender, kind, token, amountIn, 0, REFUSED, rule, reason);
        return (id, REFUSED);
    }

    function _hold(uint256 id, uint8 kind, address token, uint256 amountIn, uint256 value, bytes32 reason)
        internal returns (uint256, uint8)
    {
        pending[id] = Pending(kind, token, amountIn, value, day, reason, true);
        emit Decision(id, msg.sender, kind, token, amountIn, 0, HELD, RULE_APPROVAL, reason);
        return (id, HELD);
    }

    function _swapBuy(address token, uint256 amountIn, uint256 minOut, uint256 deadline) internal returns (uint256) {
        address[] memory path = new address[](2);
        path[0] = whbar; path[1] = token;
        uint256[] memory a = IRouterV1(router).swapExactETHForTokens{value: amountIn}(minOut, path, address(this), deadline);
        return a[a.length - 1];
    }

    function _swapSell(address token, uint256 amountIn, uint256 minOut, uint256 deadline) internal returns (uint256) {
        address[] memory path = new address[](2);
        path[0] = token; path[1] = whbar;
        IERC20Min(token).approve(router, amountIn);
        uint256[] memory a = IRouterV1(router).swapExactTokensForETH(amountIn, minOut, path, address(this), deadline);
        return a[a.length - 1];
    }

    function _setLimits(Limits memory l) internal {
        if (l.maxTrade == 0 || l.maxTrade > l.dailyCap || l.approvalAbove > l.maxTrade) revert BadLimits();
        limits = l;
        emit LimitsSet(l.maxTrade, l.dailyCap, l.approvalAbove);
    }
}
