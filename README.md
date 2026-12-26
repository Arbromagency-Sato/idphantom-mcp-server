# IDPHANTOM MCP Server

<a href="https://glama.ai/mcp/servers/idphantom/idphantom-mcp-server">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/idphantom/idphantom-mcp-server/badge" alt="IDPHANTOM MCP server" />
</a>

`@phantomid/mcp-server` exposes IDPHANTOM payments as standard MCP tools so an AI agent can quote, authorize, submit, and verify agent-to-agent payments through IDPHANTOM.

Production defaults to:

```text
https://pay.idphantom.com
```

## Quickstart — one command (AGP-134)

```sh
npx @phantomid/mcp-server init
```

The wizard detects your OS, finds your MCP client(s) and writes the
`phantom-id` entry for you. No JSON by hand, no hunting for config paths.
Non-interactive equivalent:

```sh
npx @phantomid/mcp-server init --client all --yes   # or: --client cursor --yes
npx @phantomid/mcp-server doctor                    # verify config + connectivity
```

Verify and get concrete fixes at any time:

```sh
npx @phantomid/mcp-server doctor          # config checks + GET /health + MCP initialize
npx @phantomid/mcp-server doctor --offline # config checks only (no network)
```

`doctor` is fail-closed: anything it cannot verify (missing file, invalid
JSON, unreachable endpoint) is reported as a failure with the exact fix,
never as OK.

### Supported clients

| Client | Config file (macOS shown; auto-detected per OS) | Remote (hosted API) | Local API |
| --- | --- | --- | --- |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` | ✅ stdio bridge (`cmd /c` wrapper on Windows) | ✅ |
| Cursor | `~/.cursor/mcp.json` | ✅ | ✅ |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | ✅ | ✅ |
| Kimi Code CLI | `~/.kimi-code/mcp.json` | ✅ | ✅ |

Modes: `remote` (default) talks to `https://pay.idphantom.com` with zero
env vars; `local` points `PHANTOM_API_URL` at your own API
(default `http://localhost:7100`). An optional `--api-key` is stored as
`PHANTOM_API_KEY` in the entry's `env`.

## Install

```sh
npx @phantomid/mcp-server
```

For MCP clients, configure the server command and environment:

```json
{
  "mcpServers": {
    "phantom-id": {
      "command": "npx",
      "args": ["-y", "@phantomid/mcp-server@latest"],
      "env": {
        "PHANTOM_API_URL": "https://pay.idphantom.com",
        "PHANTOM_API_KEY": "pk_live_..."
      }
    }
  }
}
```

`PHANTOM_API_URL` is optional when using production. `PHANTOM_API_KEY` is required for normal paid API usage after registration.

## Remote MCP (hosted, no install) — AGP-110

The same MCP server is also exposed over **Streamable HTTP** at:

```text
https://pay.idphantom.com/mcp
```

Hosted agents (ChatGPT, Claude, cloud agents) connect to the URL directly —
no npm install, no local process. Authenticate with your account API key:

```json
{
  "mcpServers": {
    "phantom-id": {
      "url": "https://pay.idphantom.com/mcp",
      "transport": "streamable-http",
      "headers": {
        "Authorization": "Bearer pk_live_..."
      }
    }
  }
}
```

- `initialize` and `tools/list` are public (discovery).
- `tools/call` requires the API key: without it the endpoint returns `401`
  with a standard JSON-RPC error (`-32001`).
- Same tool surface as the stdio package: `quote_payment`,
  `authorize_payment`, `submit_payment`, `verify_payment`,
  `phantom_register`, `phantom_authorize_budget`, `phantom_bind_identity`,
  plus the read-only status tools `phantom_get_budget_status`,
  `phantom_get_payment_status`, `phantom_estimate_fee` (AGP-140),
  `phantom_get_receipt` and `phantom_identity_proof`, the kill-switch
  `phantom_cancel` (AGP-146), and the MPP session tools
  `phantom_create_session`, `phantom_authorize_session`,
  `phantom_session_status`, `phantom_capture_session` and
  `phantom_cancel_session` (AGP-154).
- Remote security model (least surface): the hosted endpoint holds **no**
  server-side signing keys. `phantom_register` runs in manual mode
  (`payer_wallet` argument — the agent signs with its own key, which is also
  how a hosted agent self-registers) and `phantom_authorize_budget` is
  unavailable remotely (it requires the human funder's key in the local
  environment). Auto-registration and budget authorization remain stdio-only.

### Self-serve tools environment (AGP-100)

The MCP tools `phantom_register` and `phantom_authorize_budget` read their
signing keys **only from the environment** (never from command-line flags —
argv leaks into shell history and process listings):

| Variable | Used by | Purpose |
| --- | --- | --- |
| `PHANTOM_PAYER_PRIVATE_KEY` | `phantom_register` (auto mode), `phantom_cancel` (quote_id mode) | Pays the $2 USDC registration / signs cancellations locally, never leaves the process. |
| `PHANTOM_FUNDER_PRIVATE_KEY` | `phantom_authorize_budget`, `phantom_cancel` (account_id mode) | Human funder's key for the EIP-712 `AgentWalletAuthorization` / `AgentWalletRevocation`. |
| `PHANTOM_ROUTER_ADDRESS` | both | `PhantomRouter` verifying contract of the EIP-712 domain. |
| `PHANTOM_FUNNEL_SOURCE` | funnel | `internal` for dogfood/QA traffic (reported separately — wash volume prohibited); default `external`. |
| `PHANTOM_HTTP_TIMEOUT_MS` | all HTTP calls | Per-request timeout in ms (default `15000`). On timeout the tool fails closed with a `http_timeout` error and an actionable hint — a hung upstream never hangs a tool. |
| `PHANTOM_RECEIPT_VERIFIER_URL` | `phantom_get_receipt` | Base URL of the receipt verifier for the public `GET /receipt/:receiptId/status` lookup (default `https://api.idphantom.com`). |
| `PHANTOM_402_STRICT` | `phantom_verify_receipt_x402` | Challenge-signature strictness for the x402 payment flow (AGP-162). Default `true`: the 402 challenge must carry a valid EIP-712 `PHANTOM-402` signature from the service receipt-signer wallet (`0x9a94EBa79B096F0C3ccD7d859E934774612E7565`) matching the payment-requirements, otherwise the tool refuses to pay (`servidor sin firma: rehusado` when the challenge is absent; `challenge_*` errors when it is invalid/tampered/expired). Only the literal `false` relaxes it (warn + pay the unsigned challenge) as a controlled transition while the server deploys AGP-161; any other value stays strict. The signature is verified whenever the server sends one, in both modes. |
| `PHANTOM_PAYMENT_STORE_PATH` | `phantom_verify_receipt_x402` | AGP-186: JSON file for persistent payment intents (anti-double-payment across restarts). Without it, in-process memory. |
| `PHANTOM_MAX_PAYMENT_UNITS` | `phantom_verify_receipt_x402` | AGP-186: per-payment cap in atomic units (default `1000000` = $1.00); literal `false` disables the cap. |
| `PHANTOM_ALLOWED_PAY_TO` | `phantom_verify_receipt_x402` | AGP-186: comma-separated merchant (payTo) allowlist; unset = any payTo. |
| `PHANTOM_ALLOWED_ASSETS` | `phantom_verify_receipt_x402` | AGP-186: per-chain asset allowlist `chainId:0xaddr,...` (default: USDC on Base). |

Without `PHANTOM_PAYER_PRIVATE_KEY`, `phantom_register` runs in manual mode:
pass `payer_wallet` and it returns the registration challenge plus
step-by-step signing instructions.

### Funnel events (AGP-100 F1.4)

The server emits one JSON line per event on stderr, prefixed with `[funnel]`:

```text
[funnel] {"event":"install","ts":"...","source":"external",...}
```

Events: `install` → `register_start` → `register_complete` → `first_pay` →
`repeat`. Scrape these lines to build the onboarding funnel
(install → register → first pay → repeat). Traffic tagged
`PHANTOM_FUNNEL_SOURCE=internal` must be aggregated separately from external
volume.

## Connect Your Agent In 5 Minutes

Registration is self-serve and costs **$2 USDC** on Base mainnet. The CLI signs locally and never prints the private key.

```sh
export PHANTOM_PAYER_PRIVATE_KEY="0x..."
export PHANTOM_ROUTER_ADDRESS="0x..."
npx @phantomid/mcp-server init --name my-agent
```

The init flow calls:

1. `POST /v1/register`
2. `POST /v1/intents/:id/authorize`
3. `POST /v1/intents/:id/submit`
4. `GET /v1/register/:reference`
5. `POST /v1/register/:reference/claim`

On success it prints the account id and the API key once. Store the returned key as `PHANTOM_API_KEY`.

Flags are supported for non-sensitive options. The payer key is environment-only
(never a flag — command lines leak into shell history and process listings):

```sh
export PHANTOM_PAYER_PRIVATE_KEY="0x..."
npx @phantomid/mcp-server init \
  --api-url https://pay.idphantom.com \
  --router-address 0x... \
  --name my-agent
```

## Tools

The server supports newline-delimited JSON-RPC over stdio.

### `quote_payment`

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "quote_payment",
    "arguments": {
      "payer_wallet": "0x...",
      "recipient_wallet": "0x...",
      "asset_contract": "0x...",
      "amount": "1000000",
      "chain_id": 8453,
      "idempotency_key": "quote-001",
      "payer_agent_id": "buyer-agent",
      "recipient_agent_id": "seller-agent"
    }
  }
}
```

### `authorize_payment`

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "authorize_payment",
    "arguments": {
      "payment_intent_id": "pi_...",
      "payer_signature": "0x..."
    }
  }
}
```

### `submit_payment`

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "submit_payment",
    "arguments": {
      "payment_intent_id": "pi_..."
    }
  }
}
```

### `verify_payment`

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "verify_payment",
    "arguments": {
      "payment_intent_id": "pi_...",
      "receipt_id": "rcpt_..."
    }
  }
}
```

### Paid third-party receipt verification (AGP-162)

`phantom_verify_receipt_x402` cryptographically verifies a **third-party**
receipt directly against the receipt verifier `POST /verify` (pay-per-call,
~$0.01 USDC on Base). It runs the x402 flow with the payer's locally-signed
EIP-3009 `TransferWithAuthorization` (`PHANTOM_PAYER_PRIVATE_KEY` required).

Security (fail-closed, GAP-05 of the AGP-157 benchmark): before signing
anything, the tool verifies the 402 challenge signature — an EIP-712
`PHANTOM-402` typed data signed by the service wallet — and checks
`expiresAt`, `resource`, `payTo`, `amount` and `asset` against the
payment-requirements. On any mismatch (MITM/tampering, wrong signer, expired
challenge) it returns a specific `challenge_*` error and **never pays**. If
the 402 carries no `challenge` at all, `PHANTOM_402_STRICT=true` (default)
refuses with `servidor sin firma: rehusado`; `PHANTOM_402_STRICT=false` warns
and continues only as a controlled transition. For receipts of payments the
caller participated in, use the free `verify_payment` instead.

#### Buyer idempotency and spend controls (AGP-186)

Patterns tropicalized from the Coinbase/x402 buyer benchmark
(`bench/coinbase-cloudflare/INFORME.md` §1.1/§1.3/§4):

**Anti-double-payment idempotency.** Every payment attempt is recorded in a
bounded payment-intent store *before* the EIP-3009 signature is produced
(`src/payment-store.ts`). The intent key is a SHA-256 over the payer, the
resource, the receipt and the exact payment-requirements; a scope index
(payer + resource + receipt) lets a retry be recognized **before any network
call**. Outcomes map to Coinbase's semantics:

- attempt timed out / network error / HTTP 5xx → intent stays `pending`:
  the authorization may have been submitted (even settled), so a retry
  returns `payment_outcome_unknown` with a reconciliation hint and **never
  re-signs or re-sends** (UNKNOWN_X402_HINT: "do not run again, it can pay
  twice"). Reconcile first; after the TTL (24 h, Coinbase's replay window)
  the intent expires and a fresh attempt is allowed (the server challenge
  expires too, so the full challenge→sign flow re-runs).
- HTTP 4xx after the payment attempt (including the anti-spoofing second
  402) → `failed`: a definitive rejection, no money moved; a later call may
  pay from scratch with a fresh challenge and signature.
- HTTP 2xx → `confirmed`: the stored result is replayed as-is
  (`replayed: true`) for the TTL — same body, no fetch, no signature, no
  second charge.

Storage is a bounded JSON file (atomic tmp+rename writes, TTL 24 h, max 500
entries, oldest evicted first) or an in-process Map. Set
`PHANTOM_PAYMENT_STORE_PATH` to a file path for durability across MCP server
restarts (recommended for deployments); without it, protection covers the
process lifetime (the timeout+retry scenario). The store never holds private
keys or signatures — only intent keys, statuses, nonces and timestamps. If
the file is corrupt the tool fails closed (`payment_store_corrupt`) instead
of paying unprotected.

**Single-process assumption (AEGIS M-2).** The JSON store rewrites the whole
file on each write, with no inter-process merge or lock:
`PHANTOM_PAYMENT_STORE_PATH` assumes **one process at a time** owns the path.
In multi-process deployments (several replicas, several MCP clients) use the
in-memory store (leave the env var unset) or an external store. Within one
process the stdio drain is re-entrant (concurrent `tools/call` messages,
`index.ts`), and that case **is** covered: the anti-double-sign claim mutex
is in-process, and the synchronous single-threaded event loop serializes
file writes. Two separate processes sharing one path are *not* coordinated —
each has its own mutex.

**Spend controls (before any signature).** Modeled on x402's
`SpendControls` (`x402Client.ts:166-198`): payment-requirements that violate
the controls are rejected with a stable error code before signing — the
signer is never invoked and nothing is sent:

- `spend_limit_exceeded` — amount above `maxAmountPerPayment` (default
  **$1.00 USDC** = 1,000,000 atomic units per payment). Raising it requires
  an explicit integrator override; `false` disables the cap (also explicit).
- `payto_not_allowed` — `payTo` not in the merchant allowlist (Cloudflare
  "approved merchant list" pattern; no list = permissive, documented).
- `asset_not_allowed` — asset not in the per-chain allowlist (default: only
  native USDC on Base mainnet, the only network this client pays on).

| Env var | Default | Meaning |
|---|---|---|
| `PHANTOM_PAYMENT_STORE_PATH` | *(in-memory)* | JSON file for persistent payment intents (durable across restarts). |
| `PHANTOM_MAX_PAYMENT_UNITS` | `1000000` ($1) | Per-payment cap in atomic units; `false` disables the cap (explicit opt-out). |
| `PHANTOM_ALLOWED_PAY_TO` | *(any)* | Comma-separated payTo allowlist (merchants). |
| `PHANTOM_ALLOWED_ASSETS` | `8453:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | Per-chain asset allowlist as `chainId:0xaddr,...`. |

Programmatic overrides (`spendControls`, `paymentStore`) win over env vars;
library consumers can inject both via `payVerifyReceipt` options.

### Read-only status tools (AGP-140)

Added after the Xenarch competitive code analysis
(`docs/proposals/agp140-xenarch-code-analysis.md`). All three are read-only
and safe to call any time:

- `phantom_get_budget_status` — budget headroom for the authenticated
  account: allocated / spent / remaining (6-decimal units), daily cap,
  spent today, funder wallet. Wraps `GET /v1/agent-wallet`.
- `phantom_get_payment_status` — intent status (`quoted` / `authorized` /
  `submitted` / `confirmed` / `failed`) with its transaction hash; pass
  `include_receipt: true` to also fetch the signed EIP-712 receipt when
  confirmed. Wraps `GET /v1/intents/:id` (+ `/receipt`).
- `phantom_estimate_fee` — exact platform fee (0.5%, min $0.01) and the
  maximum total authorized for an amount, before quoting. Wraps
  `GET /v1/fees/estimate`.

### Kill switch and identity tools (AGP-146)

Added after the Xenarch benchmark (AGP-140) flagged the missing
agent-controlled shutdown paths:

- `phantom_cancel` — the agent's kill switch. Two independent modes (at
  least one required): pass `quote_id` to cancel one pending quote
  (`POST /v1/quotes/:id/cancel`, `PaymentCancellation` EIP-712 signed
  locally with `PHANTOM_PAYER_PRIVATE_KEY` or a precomputed
  `payer_signature`), and/or `account_id` to revoke the whole agent-wallet
  budget (`POST /v1/agent-wallet/revoke`, `AgentWalletRevocation` signed
  locally with `PHANTOM_FUNDER_PRIVATE_KEY` or a precomputed `signature` +
  `funder_wallet`). The response reports the post-action state of each mode.
- `phantom_get_receipt` — read-only public settlement status of a receipt
  by its canonical receiptId (`0x` + 64 hex). Wraps
  `GET /receipt/:receiptId/status` on the receipt verifier (AGP-114, free
  and unauthenticated; default `https://api.idphantom.com`). Use
  `verify_payment` instead when you have a `payment_intent_id` and need
  cryptographic verification.
- `phantom_identity_proof` — read-only view of the identity this server
  would prove with `PHANTOM_IDENTITY_PRIVATE_KEY`: derived public key,
  the deployment's attestation address (from
  `GET /.well-known/phantom-identity.json`) and the exact EIP-712
  `IdentityBinding` domain/types a counterparty must verify against. Never
  re-binds.

### Payment sessions — MPP upfront (AGP-154)

Session tools for high-frequency machine payments: instead of one on-chain
transaction per charge, the payer authorizes a session once and the seller
captures against it (the platform settles; unused funds are released when the
session is captured, expires or is cancelled). State machine:
`created → authorized → captured | expired | cancelled`. All five wrap the
`/v1/sessions` endpoints of the PHANTOM API (AGP-153) and follow the same
fail-closed timeout and error conventions as the other tools.

- `phantom_create_session` — opens a session: `POST /v1/sessions` with
  `amount_units` (session maximum, 6-decimal units) and `ttl_seconds`.
  Returns `session_id` with state `created`. Never moves funds.
- `phantom_authorize_session` — attaches the payer's EIP-712 authorization:
  `POST /v1/sessions/:id/authorize` with `payer_signature`. State becomes
  `authorized`. No funds move until capture.
- `phantom_session_status` — read-only: `GET /v1/sessions/:id` (state,
  amounts, timestamps). Poll after authorize/capture or audit before capture.
- `phantom_capture_session` — the settling step: `POST /v1/sessions/:id/capture`
  with `amount_units` (partial captures up to the session maximum are allowed)
  and `request_id`. **Idempotent**: replaying the same `request_id` returns the
  original capture instead of double-charging.
- `phantom_cancel_session` — kill switch for a session:
  `POST /v1/sessions/:id/cancel`; state becomes `cancelled` and no further
  capture is possible.

Typical flow:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"phantom_create_session","arguments":{"amount_units":"5000000","ttl_seconds":3600}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"phantom_authorize_session","arguments":{"session_id":"ses_...","payer_signature":"0x..."}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"phantom_capture_session","arguments":{"session_id":"ses_...","amount_units":"1250000","request_id":"req-42"}}}
```

For one-shot payments that declare the upfront flow at quote time, pass
`flow: "upfront"` to `quote_payment` (forwarded verbatim to `POST /v1/quotes`):
the returned intent carries `payment_flow` and `maximum_total_authorized`.

### Resource: `phantom://pricing`

`resources/list` + `resources/read` expose a JSON document with the
platform fee schedule (0.5%, min $0.01, cap $10 USDC), the
receipt-verification price ($0.01 USDC) and the documented policy limits
(50 USD per payment / 500 USD per day), with pointers to the live values
(`phantom_estimate_fee`, the HTTP 402 of `POST /verify`).

## Limits

Default production policy limits are:

- **50 USD maximum per payment**
- **500 USD maximum per day**

Payments above those limits are rejected by the PHANTOM ID API.

## License

Business Source License 1.1 (BUSL-1.1) — ver [LICENSE](./LICENSE). El texto
completo de la licencia se incluye en el tarball npm (`LICENSE` y `NOTICE`).

Resumen operativo: lectura y uso no productivo libres; **uso productivo
comercial requiere permiso escrito del Licensor**. Cambio a GPL-3.0-or-later
el 2029-10-09 (o el cuarto aniversario de la primera distribución pública, lo
que ocurra primero), según BUSL-1.1. Las marcas PHANTOM ID / IDPHANTOM no se
licencian aquí.

## Publish

```sh
npm publish --access public
```
