import { createFunnel, type Funnel } from "./funnel";
import { Wallet } from "ethers";
import { authorizeBudget, POLICY_TEMPLATES, type PolicyTemplateName } from "./budget";
import { runBindIdentity, runIdentityProof } from "./identity";
import { cancelQuote, revokeAgentWallet } from "./cancel";
import { PRICING_RESOURCE_URI, pricingInfo } from "./pricing";
import { DEFAULT_HTTP_TIMEOUT_MS, fetchWithTimeout, isHttpTimeoutError, timeoutErrorBody, resolveHttpTimeoutMs } from "./http";
import { API_KEY_ONE_TIME_WARNING, registerManual, runRegisterFlow } from "./register";
// AGP-162: pago x402 del verifier con verificación fail-closed del reto 402.
import { payVerifyReceipt } from "./x402pay";
// AGP-202: wire real de sesiones + firmas EIP-712 locales (mirror de
// apps/api/src/sessions.ts).
import {
  BASE_MAINNET_USDC,
  DEFAULT_SESSION_CHAIN_ID,
  MAX_WIRE_NONCE,
  SESSION_AUTH_TYPES,
  SESSION_CANCEL_TYPES,
  buildSessionAuthorization,
  buildSessionCancellation,
  defaultAuthorizeExpiresAt,
  randomNonce,
  randomRequestId,
  resolveAmountUnits,
  sessionDomain,
  type SessionView,
} from "./sessions";
// AGP-186: idempotencia persistente anti-doble-pago del buyer.
import { createPaymentStoreFromEnv, type PaymentStore } from "./payment-store";
// AGP-188 (fix AEGIS M-1): el binding pago↔reto y el contrato del challenge
// v2 se re-exportan desde el entry point para que el servidor (apps/api)
// importe la MISMA referencia de derivación desde "@phantomid/mcp-server"
// publicado en vez de duplicarla (docs/CHALLENGE-V2-COMPAT.md).
export {
  assertPaymentBinding,
  derivePaymentNonce,
  PHANTOM402_PAYMENT_REALM,
  PHANTOM402_V2_DOMAIN,
  PHANTOM402_V2_TYPES,
} from "./verify402";
export type {
  Phantom402ChallengeV2,
  Phantom402MessageV2,
  Phantom402NonceCache,
} from "./verify402";
// AGP-105 fix: serverInfo.version sale de package.json (source of truth).
// tsc emite el require y resuelve contra el package.json real del paquete
// publicado (bin: dist/src/index.js -> ../package.json).
import pkg from "../package.json";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface PhantomMcpConfig {
  apiBaseUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  /** AGP-100: configuración self-serve (TODO env-only, nunca argv — AGP-057). */
  payerPrivateKey?: string;
  funderPrivateKey?: string;
  /** AGP-123: clave de identidad portátil (env PHANTOM_IDENTITY_PRIVATE_KEY)
   *  para phantom_bind_identity; la firma PoP se produce localmente. */
  identityPrivateKey?: string;
  routerAddress?: string;
  chainId?: number;
  /** AGP-202: token por defecto de las sesiones de pago (default USDC Base). */
  assetContract?: string;
  /** AGP-146: timeout por request HTTP en ms (default 15s). Fail-closed con
   *  error http_timeout accionable. Configurable por env PHANTOM_HTTP_TIMEOUT_MS. */
  httpTimeoutMs?: number;
  /** AGP-146: base URL del receipt verifier para phantom_get_receipt
   *  (default https://api.idphantom.com, env PHANTOM_RECEIPT_VERIFIER_URL). */
  receiptVerifierUrl?: string;
  /** F1.4: taggeo del funnel. Default "external". internal = dogfood/QA,
   *  reportar separado (wash volume prohibido, AGP-102). */
  funnelSource?: "internal" | "external";
  funnelSink?: (line: string) => void;
  /** AGP-186: store de idempotencia de pagos x402. Default: resolución por
   *  entorno (PHANTOM_PAYMENT_STORE_PATH → JSON en disco; sin la variable,
   *  memoria del proceso). Inyectable en tests. */
  paymentStore?: PaymentStore;
}

/** Envelope MCP real de todas las tools: content[0].text lleva el cuerpo JSON
 * de la API (o un objeto { error } si isError). */
const TOOL_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    content: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["text"], description: "Always 'text'." },
          text: { type: "string", description: "Response body of the IDPHANTOM API as a JSON string." },
        },
        required: ["type", "text"],
      },
    },
    isError: { type: "boolean", description: "True when the API call failed; text carries { error: { code, message } }." },
  },
  required: ["content"],
} as const;

const TOOLS = [
  {
    name: "phantom_register",
    title: "Register an IDPHANTOM account (self-serve)",
    description:
      "One-line onboarding: creates an IDPHANTOM account for the configured payer wallet, pays the " +
      "$2 USDC registration with a locally-signed EIP-712 authorization and returns the api_key. " +
      "Requires PHANTOM_PAYER_PRIVATE_KEY and PHANTOM_ROUTER_ADDRESS in the environment. The api_key " +
      "is shown exactly ONCE in this response — store it as PHANTOM_API_KEY immediately. " +
      "Without a payer key configured, pass payer_wallet to get manual instructions instead.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Optional display name for the account (default 'phantom-agent')." },
        payer_wallet: { type: "string", description: "Manual mode (no PHANTOM_PAYER_PRIVATE_KEY): your EVM address; the tool returns the registration challenge plus step-by-step signing instructions." },
        timeout_ms: { type: "number", description: "Auto mode: max wait for on-chain confirmation (default 180000)." },
        poll_interval_ms: { type: "number", description: "Auto mode: poll interval for the registration status (default 3000)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Register an IDPHANTOM account (self-serve)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_authorize_budget",
    title: "Authorize a spending budget for an account",
    description:
      "Funder-signed EIP-712 AgentWalletAuthorization: lets an account spend up to max_units of USDC " +
      "(6-decimal units, e.g. '1000000' = $1) with an optional daily cap, without giving away the wallet. " +
      "Requires PHANTOM_FUNDER_PRIVATE_KEY in the environment; the signature is produced locally. " +
      "Policy templates: 'micro' ($1/tx, $5/day, 30d) and 'subscriptions' ($2/tx, $5/day, 30d) — pilot caps " +
      "kept deliberately low; explicit max_units/daily_cap_units/expires_in_days override any template. " +
      "The account's own api_key is sent as authentication (first binding requires it).",
    inputSchema: {
      type: "object",
      required: ["account_id"],
      properties: {
        account_id: { type: "string", description: "IDPHANTOM account that will spend the budget (e.g. acc_...)." },
        policy_template: { type: "string", enum: ["micro", "subscriptions", "custom"], description: "Named pilot policy (default 'micro'); use 'custom' with explicit caps." },
        max_units: { type: "string", description: "Explicit per-tx cap in 6-decimal units; overrides the template." },
        daily_cap_units: { type: "string", description: "Optional explicit daily cap in 6-decimal units; overrides the template." },
        expires_in_days: { type: "number", description: "Validity window in days (default from template; max 365)." },
        nonce: { type: "string", description: "Unique nonce per funder (default: current timestamp in ms); replays return 409." },
        api_key: { type: "string", description: "Account api_key to authenticate the call; defaults to the server's PHANTOM_API_KEY." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Authorize a spending budget for an account",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_bind_identity",
    title: "Bind a portable agent identity (AGP-123)",
    description:
      "Registers an agent_id as a portable identity for this account via POST /v1/identity/bind. " +
      "The proof-of-possession is an EIP-712 IdentityBinding signature produced LOCALLY with " +
      "PHANTOM_IDENTITY_PRIVATE_KEY (environment variable only, never a command-line flag — AGP-057); " +
      "the private key never leaves this process, only the signature is sent. Idempotent: replaying the " +
      "same bind returns the existing binding. attestation_address comes from GET " +
      "/.well-known/phantom-identity.json of the PHANTOM deployment (field attestation_address) — pass it " +
      "here together with the chain_id so the local signature domain matches the server's. Key rotation is " +
      "NOT exposed here (it needs the old AND new keys); call POST /v1/identity/rotate directly instead.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "attestation_address", "chain_id"],
      properties: {
        agent_id: { type: "string", description: "Portable agent identifier to bind to this account (1..128 chars), e.g. an A2A agent card ID." },
        attestation_address: { type: "string", description: "Attestation service address from GET /.well-known/phantom-identity.json (field attestation_address)." },
        chain_id: { type: "number", description: "EVM chain ID of the PHANTOM deployment (production: 8453 = Base mainnet)." },
        epoch: { type: "number", description: "Identity epoch for this binding (default 1; increment only via rotation)." },
        issued_at: { type: "number", description: "Unix seconds issuance timestamp (default: now)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Bind a portable agent identity (AGP-123)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "quote_payment",
    title: "Quote a payment",
    description:
      "Create an IDPHANTOM payment quote with transparent platform fee (0.5%, min $0.01 USDC). " +
      "Returns a payment intent ready for the payer's EIP-712 signature. Free: quoting never moves funds.",
    inputSchema: {
      type: "object",
      required: ["payer_wallet", "recipient_wallet", "asset_contract", "amount", "chain_id", "idempotency_key"],
      properties: {
        payer_wallet: { type: "string", description: "EVM address of the payer wallet (0x..., checksummed)." },
        recipient_wallet: { type: "string", description: "EVM address of the recipient wallet (0x...)." },
        asset_contract: { type: "string", description: "ERC-20 token contract to pay with, e.g. USDC on Base: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913." },
        amount: { type: "string", description: "Token amount in smallest units (6 decimals for USDC), e.g. '2500000' = $2.50." },
        chain_id: { type: "number", description: "EVM chain ID: 8453 = Base mainnet." },
        idempotency_key: { type: "string", description: "Unique client-generated key; safe retries return the same quote instead of duplicating it." },
        payer_agent_id: { type: "string", description: "Optional A2A agent card ID of the payer, for discovery and audit." },
        recipient_agent_id: { type: "string", description: "Optional A2A agent card ID of the recipient." },
        metadata: { type: "object", description: "Optional free-form key/value object attached to the quote (surfaced in receipts)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Quote a payment",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "authorize_payment",
    title: "Authorize a payment",
    description:
      "Attach the payer's EIP-712 PaymentAuthorization signature to a quoted payment intent. " +
      "The signature is produced locally by the payer's wallet; it authorizes up to maximumTotalAuthorized, " +
      "expiring at expiresAt. No funds move until submit_payment.",
    inputSchema: {
      type: "object",
      required: ["payment_intent_id", "payer_signature"],
      properties: {
        payment_intent_id: { type: "string", description: "Payment intent ID returned by quote_payment." },
        payer_signature: { type: "string", description: "EIP-712 signature (0x, 65 bytes) of the PaymentAuthorization typed data, signed by payer_wallet." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Authorize a payment",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "submit_payment",
    title: "Submit a payment",
    description:
      "Broadcast an authorized payment intent through IDPHANTOM. The platform relays the on-chain " +
      "transaction; exactly one broadcast per intent is enforced server-side (retries return the " +
      "already-submitted transaction hash). This is the step that settles funds.",
    inputSchema: {
      type: "object",
      required: ["payment_intent_id"],
      properties: {
        payment_intent_id: { type: "string", description: "Authorized payment intent ID to broadcast and settle." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Submit a payment",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "verify_payment",
    title: "Verify a payment receipt",
    description:
      "Verify an IDPHANTOM payment receipt: cryptographic checks (EIP-712 signature, payer recovery), " +
      "expiry, and the on-chain state of the authorization (free/used/cancelled). Free for receipts " +
      "of payments the caller participated in; paid via the receipt-verifier for third-party receipts.",
    inputSchema: {
      type: "object",
      required: ["payment_intent_id"],
      properties: {
        payment_intent_id: { type: "string", description: "Payment intent ID to verify." },
        receipt_id: { type: "string", description: "Optional specific receipt ID when several receipts exist for the intent." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Verify a payment receipt",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  // AGP-140: tres tools de consulta de estado coherentes con el modelo
  // receipts+budgets (análisis competitivo Xenarch — ver
  // docs/proposals/agp140-xenarch-code-analysis.md). Todos read-only.
  {
    name: "phantom_get_budget_status",
    title: "Get the account's spending budget status",
    description:
      "Read-only view of the agent-wallet budget authorized with phantom_authorize_budget: " +
      "allocated / spent / remaining USDC units (6 decimals), daily cap, spent today, funder wallet " +
      "and binding mode. Use before spending to check remaining headroom, or to audit an agent's " +
      "budget. Requires the account's PHANTOM_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Get the account's spending budget status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_get_payment_status",
    title: "Get the status of a payment intent",
    description:
      "Read-only status of a payment intent (quoted / authorized / submitted / confirmed / failed) " +
      "with its on-chain transaction hash once settled. Pass include_receipt=true to also fetch the " +
      "signed EIP-712 receipt when the intent is confirmed. Use to poll after submit_payment when " +
      "cryptographic verification is not needed; use verify_payment for full receipt verification.",
    inputSchema: {
      type: "object",
      required: ["payment_intent_id"],
      properties: {
        payment_intent_id: { type: "string", description: "Payment intent ID returned by quote_payment." },
        include_receipt: { type: "boolean", description: "Also fetch the signed receipt when the intent is confirmed (default false)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Get the status of a payment intent",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_estimate_fee",
    title: "Estimate the platform fee for an amount",
    description:
      "Price discovery before quoting: given an amount in 6-decimal USDC units, returns the exact " +
      "platform fee (0.5%, min $0.01), the maximum total the payer will be asked to authorize, the " +
      "current fee schedule (fee_bps, min_fee, max_fee_cap) and an estimated gas figure. Free and " +
      "read-only — the same fee quote_payment applies.",
    inputSchema: {
      type: "object",
      required: ["amount"],
      properties: {
        amount: { type: "string", description: "Amount in smallest units (6 decimals for USDC), e.g. '2500000' = $2.50." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Estimate the platform fee for an amount",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  // AGP-146: kill switch del agente (benchmark Xenarch AGP-140) + consultas de
  // estado faltantes. phantom_cancel es destructivo; los otros dos read-only.
  {
    name: "phantom_cancel",
    title: "Cancel a pending quote and/or revoke the agent-wallet budget",
    description:
      "Kill switch for the agent's own spending. Two independent modes (at least one is required): " +
      "(1) quote_id — cancels a pending quote/payment via POST /v1/quotes/:id/cancel. The " +
      "PaymentCancellation EIP-712 signature is produced LOCALLY with PHANTOM_PAYER_PRIVATE_KEY " +
      "(or pass payer_signature precomputed). (2) account_id — revokes the agent-wallet budget " +
      "via POST /v1/agent-wallet/revoke: remaining goes to 0 for future spending (already-spent " +
      "funds are untouched). The AgentWalletRevocation EIP-712 signature is produced LOCALLY with " +
      "PHANTOM_FUNDER_PRIVATE_KEY (or pass signature + funder_wallet precomputed). Both modes in " +
      "one call run sequentially and the response reports the post-action state of each.",
    inputSchema: {
      type: "object",
      properties: {
        quote_id: { type: "string", description: "Quote/payment intent ID to cancel (kill switch parcial for one pending payment)." },
        payer_signature: { type: "string", description: "Precomputed EIP-712 PaymentCancellation signature (0x, 65 bytes); skips local signing with PHANTOM_PAYER_PRIVATE_KEY." },
        account_id: { type: "string", description: "Account whose agent-wallet budget will be revoked, e.g. acc_... (kill switch total)." },
        signature: { type: "string", description: "Precomputed EIP-712 AgentWalletRevocation signature (0x, 65 bytes); skips local signing with PHANTOM_FUNDER_PRIVATE_KEY." },
        funder_wallet: { type: "string", description: "Funder wallet address, required only with a precomputed signature and no PHANTOM_FUNDER_PRIVATE_KEY." },
        nonce: { type: "string", description: "Unique revocation nonce per funder (default: current timestamp in ms); replays return 409." },
        expires_in_minutes: { type: "number", description: "Validity of the revocation signature in minutes (default 15, max 60)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Cancel a pending quote and/or revoke the agent-wallet budget",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_get_receipt",
    title: "Get the public settlement status of a receipt",
    description:
      "Read-only lookup of a settlement receipt by its canonical receiptId (0x + 64 hex, as " +
      "returned by the receipt verifier). Wraps the public AGP-114 endpoint " +
      "GET /receipt/:receiptId/status on the receipt verifier (default https://api.idphantom.com, " +
      "override with PHANTOM_RECEIPT_VERIFIER_URL): returns the settlement state (settled/free/used), " +
      "payment facts (from, to, amount, asset, chain), settlement tx, block and timestamp. Free, " +
      "unauthenticated and rate-limited per IP. For verifying a receipt cryptographically from a " +
      "payment_intent_id, use verify_payment instead (this endpoint takes the receiptId, not the " +
      "account-internal receipt_ref).",
    inputSchema: {
      type: "object",
      required: ["receipt_id"],
      properties: {
        receipt_id: { type: "string", description: "Canonical receipt ID: 0x followed by 64 hex chars." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Get the public settlement status of a receipt",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  // AGP-154: tools de sesiones MPP (espejo de los endpoints /v1/sessions de
  // apps/api, AGP-153). Máquina de estados: created → authorized →
  // captured | expired | cancelled. capture es idempotente por request_id.
  {
    name: "phantom_create_session",
    title: "Create a payment session (MPP upfront hold)",
    description:
      "Opens a payment session: POST /v1/sessions with amount (6-decimal USDC units), " +
      "payer_wallet, recipient_wallet and asset_contract. payer_wallet defaults to the wallet " +
      "derived from PHANTOM_PAYER_PRIVATE_KEY; asset_contract defaults to native USDC on Base " +
      "(env PHANTOM_ASSET_CONTRACT overrides) and chain_id to PHANTOM_CHAIN_ID (default 8453). " +
      "The API returns session_id with state 'created'; the payer then authorizes the session " +
      "(phantom_authorize_session) and the seller captures against it (phantom_capture_session). " +
      "Created sessions expire after ttl_seconds if never authorized. Quoting/creating never " +
      "moves funds — funds move only on capture.",
    inputSchema: {
      type: "object",
      required: ["recipient_wallet", "ttl_seconds"],
      properties: {
        amount: { type: "string", description: "Maximum amount of the session in smallest units (6 decimals for USDC), e.g. '5000000' = $5.00. (Alias: amount_units.)" },
        amount_units: { type: "string", description: "Alias of amount, kept for backward compatibility." },
        ttl_seconds: { type: "number", description: "Time-to-live of the session in seconds (positive integer; the session expires if not authorized/used within this window)." },
        recipient_wallet: { type: "string", description: "Seller wallet that will capture against this session (required)." },
        payer_wallet: { type: "string", description: "Payer wallet. Default: derived from PHANTOM_PAYER_PRIVATE_KEY." },
        asset_contract: { type: "string", description: "Token contract. Default: native USDC on Base (env PHANTOM_ASSET_CONTRACT overrides)." },
        chain_id: { type: "number", description: "Chain id of the session. Default: PHANTOM_CHAIN_ID or 8453." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Create a payment session (MPP upfront hold)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_authorize_session",
    title: "Authorize a payment session",
    description:
      "Attaches the payer's EIP-712 SessionAuthorization to a created session: " +
      "POST /v1/sessions/:id/authorize. By default the tool signs LOCALLY with " +
      "PHANTOM_PAYER_PRIVATE_KEY over the PhantomPay domain (needs PHANTOM_ROUTER_ADDRESS as " +
      "verifying contract): maximumTotalAuthorized defaults to the session amount, nonce is " +
      "random, expiresAt defaults to now+1h bounded by the session TTL. The signed values are " +
      "returned alongside the API response for audit. Alternative: pass a precomputed " +
      "payer_signature together with maximum_total_authorized, nonce and expires_at and the " +
      "tool forwards them as-is. Moves the session to state 'authorized'; no funds move until capture.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string", description: "Session ID returned by phantom_create_session." },
        maximum_total_authorized: { type: "string", description: "Optional spend cap (defaults to the session amount). Required when passing a precomputed payer_signature." },
        nonce: { type: "string", description: "Optional explicit nonce (defaults to a random uint256). Required when passing a precomputed payer_signature." },
        expires_at: { type: "number", description: "Optional authorization expiry in unix seconds (defaults to now+1h bounded by session TTL). Required when passing a precomputed payer_signature." },
        payer_signature: { type: "string", description: "Optional precomputed EIP-712 signature (0x, 65 bytes). If omitted, the tool signs locally with PHANTOM_PAYER_PRIVATE_KEY." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Authorize a payment session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_session_status",
    title: "Get the status of a payment session",
    description:
      "Read-only status of a payment session (created / authorized / captured / expired / cancelled) " +
      "with amounts and timestamps. Wraps GET /v1/sessions/:id. Use to poll after authorize/capture " +
      "or to audit a session before capturing.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string", description: "Session ID returned by phantom_create_session." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Get the status of a payment session",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_capture_session",
    title: "Capture against an authorized payment session",
    description:
      "Captures amount from an authorized session: POST /v1/sessions/:id/capture with " +
      "amount and request_id. This is the step that settles funds; amount may be partial " +
      "(up to the session maximum). request_id auto-generates when omitted; pass your own to " +
      "make retries idempotent — replaying the same request_id returns the original capture " +
      "instead of double-charging. After capture (or when ttl elapses) the session moves to " +
      "'captured' / 'expired' and the remainder is released.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string", description: "Authorized session ID to capture against." },
        amount: { type: "string", description: "Amount to capture in smallest units (6 decimals for USDC), e.g. '1250000' = $1.25; must not exceed the session maximum. (Alias: amount_units.)" },
        amount_units: { type: "string", description: "Alias of amount, kept for backward compatibility." },
        request_id: { type: "string", description: "Optional client-generated idempotency key; auto-generated when omitted. Reusing the same value makes retries safe." },
        final: { type: "boolean", description: "Optional: mark this capture as the final one, releasing any remainder immediately." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Capture against an authorized payment session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_cancel_session",
    title: "Cancel a payment session",
    description:
      "Cancels a created or authorized session, releasing the hold: POST /v1/sessions/:id/cancel. " +
      "The session moves to state 'cancelled' and nothing can be captured afterwards. By default " +
      "the tool signs the EIP-712 SessionCancellation LOCALLY with PHANTOM_PAYER_PRIVATE_KEY; " +
      "pass payer_signature to forward a precomputed one. Destructive: cancelling an authorized " +
      "session the seller expected to capture may leave an unpaid consumption — prefer letting " +
      "the ttl expire when the seller still needs to capture.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: { type: "string", description: "Session ID to cancel." },
        payer_signature: { type: "string", description: "Optional precomputed EIP-712 SessionCancellation signature. If omitted, the tool signs locally with PHANTOM_PAYER_PRIVATE_KEY." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Cancel a payment session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_verify_receipt_x402",
    title: "Verify a third-party receipt (paid, x402 + EIP-3009)",
    description:
      "Cryptographic verification of a THIRD-PARTY receipt via the receipt verifier POST /verify " +
      "(pay-per-call, ~$0.01 USDC on Base, settled with a locally-signed EIP-3009 TransferWithAuthorization " +
      "sent as X-Payment). AGP-162 security: the signed 402 challenge (EIP-712 PHANTOM-402, service wallet) " +
      "is verified BEFORE signing anything — amount/payTo/asset/resource/expiry are checked against the " +
      "payment-requirements and fail closed on any mismatch (MITM/tampering). Requires " +
      "PHANTOM_PAYER_PRIVATE_KEY. If the 402 carries no challenge, PHANTOM_402_STRICT=true (default) refuses " +
      "to pay ('servidor sin firma: rehusado'); set it to false only as a controlled transition. AGP-188: with " +
      "v2 challenges (Phantom402ChallengeV2) the EIP-3009 nonce is derived from the challenge (payment bound to " +
      "this challenge only) and the authorization fits the signed payment window; v1 challenges still pay with " +
      "a deprecation warning. For receipts of payments the caller participated in, use the free verify_payment instead.",
    inputSchema: {
      type: "object",
      required: ["receipt"],
      properties: {
        receipt: {
          type: "object",
          description: "Signed ReceiptInput to verify (paymentIntentId, payer, recipient, token, amount, platformFee, maximumTotalAuthorized, nonce, expiresAt, signature).",
        },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Verify a third-party receipt (paid, x402 + EIP-3009)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "phantom_identity_proof",
    title: "Get the agent's portable identity proof (read-only)",
    description:
      "Read-only view of the identity this MCP would prove with PHANTOM_IDENTITY_PRIVATE_KEY: " +
      "the derived public key, the deployment's attestation address (from GET " +
      "/.well-known/phantom-identity.json) and the exact EIP-712 IdentityBinding domain/types a " +
      "counterparty must use to verify a proof-of-possession. NEVER re-binds: the authoritative " +
      "binding state (issued_at/epoch) lives server-side and the API exposes only POST " +
      "/v1/identity/bind and /rotate. The private key is used ONLY to derive the public key " +
      "locally; it never leaves this process. Optional agent_id is echoed into the proof so a " +
      "verifier knows which binding this key claims.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Optional portable agent identifier this key claims (echoed into the proof)." },
      },
    },
    outputSchema: TOOL_OUTPUT_SCHEMA,
    annotations: {
      title: "Get the agent's portable identity proof (read-only)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
] as const;

export function mcpTools(): unknown[] {
  return [...TOOLS];
}

/** Contexto opcional por mensaje (AGP-110): permite que un transporte remoto
 *  inyecte la API key del CALLER (header Authorization) distinta de la key
 *  estática del proceso (stdio). El stdio nunca pasa contexto: comportamiento
 *  idéntico al pre-AGP-110. */
export interface McpRequestContext {
  apiKey?: string;
}

export function createMcpHandler(config: PhantomMcpConfig) {
  const fetchImpl = config.fetchImpl ?? fetch;
  const baseUrl = config.apiBaseUrl.replace(/\/+$/, "");
  const funnel = createFunnel(config.funnelSource ?? "external", config.funnelSink);
  // AGP-146: timeout fail-closed en todos los fetch de las tools.
  const httpTimeoutMs = config.httpTimeoutMs ?? resolveHttpTimeoutMs();
  const receiptVerifierUrl = (config.receiptVerifierUrl ?? "https://api.idphantom.com").replace(/\/+$/, "");
  // AGP-186: store anti-doble-pago compartido por todas las tools/calls del
  // proceso (un retry del caller contra EL MISMO proceso reconcilia contra
  // el intento persistido). Persistente en disco si hay
  // PHANTOM_PAYMENT_STORE_PATH; si no, memoria del proceso.
  const paymentStore = config.paymentStore ?? createPaymentStoreFromEnv(process.env);

  return async function handle(
    request: JsonRpcRequest,
    context?: McpRequestContext
  ): Promise<JsonRpcResponse | null> {
    const id = request.id ?? null;
    if (request.method === "notifications/initialized") return null;

    if (request.method === "initialize") {
      return ok(id, {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "phantom-mcp-server", version: pkg.version },
        capabilities: { tools: {}, resources: {} },
      });
    }

    if (request.method === "tools/list") {
      return ok(id, { tools: mcpTools() });
    }

    // AGP-146: resource MCP phantom://pricing (precio por verificación, fee
    // de plataforma y límites documentados — ver src/pricing.ts).
    if (request.method === "resources/list") {
      return ok(id, {
        resources: [
          {
            uri: PRICING_RESOURCE_URI,
            name: "PHANTOM ID pricing and limits",
            description: "Platform fee schedule, receipt-verification price and documented policy limits.",
            mimeType: "application/json",
          },
        ],
      });
    }

    if (request.method === "resources/read") {
      const params = request.params as { uri?: string } | undefined;
      if (params?.uri !== PRICING_RESOURCE_URI) {
        return fail(id, -32002, `Resource not found: ${params?.uri ?? ""}`);
      }
      return ok(id, {
        contents: [
          {
            uri: PRICING_RESOURCE_URI,
            mimeType: "application/json",
            text: JSON.stringify(pricingInfo(), null, 2),
          },
        ],
      });
    }

    if (request.method === "tools/call") {
      const params = request.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
      try {
        const result = await callTool(
          { baseUrl, fetchImpl, apiKey: context?.apiKey ?? config.apiKey, config, funnel, httpTimeoutMs, receiptVerifierUrl, paymentStore },
          params?.name,
          params?.arguments ?? {}
        );
        return ok(id, result);
      } catch (e) {
        if (isHttpTimeoutError(e)) {
          // Fail-closed explícito: un timeout nunca se degrada a tool_error opaco.
          return ok(id, text(timeoutErrorBody(e.url, e.timeoutMs), true));
        }
        return ok(id, text({ error: { code: "tool_error", message: e instanceof Error ? e.message : String(e) } }, true));
      }
    }

    return fail(id, -32601, "Method not found");
  };
}

interface ToolContext {
  baseUrl: string;
  fetchImpl: FetchLike;
  apiKey: string | undefined;
  config: PhantomMcpConfig;
  funnel: Funnel;
  httpTimeoutMs: number;
  receiptVerifierUrl: string;
  paymentStore: PaymentStore;
}

async function callTool(
  ctx: ToolContext,
  name: string | undefined,
  args: Record<string, unknown>
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const { baseUrl, fetchImpl, apiKey, httpTimeoutMs } = ctx;
  let response;
  if (name === "phantom_register") {
    return await callRegister(ctx, args);
  } else if (name === "phantom_authorize_budget") {
    return await callAuthorizeBudget(ctx, args);
  } else if (name === "phantom_bind_identity") {
    return await callBindIdentity(ctx, args);
  } else if (name === "phantom_cancel") {
    return await callCancel(ctx, args);
  } else if (name === "phantom_get_receipt") {
    const receiptId = requireString(args.receipt_id, "receipt_id");
    if (!/^0x[0-9a-fA-F]{64}$/.test(receiptId)) {
      return text({ error: { code: "validation_error", message: "receipt_id must be the canonical receipt ID: 0x followed by 64 hex chars" } }, true);
    }
    // AGP-146: endpoint público AGP-114 del receipt verifier (sin auth, por
    // receiptId). Elección documentada: la API /v1/receipts/verify exige
    // payment_intent_id (ya cubierto por verify_payment) y usa el
    // receipt_ref interno de la cuenta; /receipt/:receiptId/status toma
    // exactamente el receiptId canónico 0x+64hex y devuelve el estado.
    response = await getJson(fetchImpl, `${ctx.receiptVerifierUrl}/receipt/${encodeURIComponent(receiptId.toLowerCase())}/status`, undefined, httpTimeoutMs);
  } else if (name === "phantom_verify_receipt_x402") {
    // AGP-162: verificación pagada de receipts de terceros contra el
    // receipt verifier. Fail-closed: sin PHANTOM_PAYER_PRIVATE_KEY no hay
    // pago; la firma del reto 402 se verifica antes de firmar el EIP-3009.
    if (!ctx.config.payerPrivateKey) {
      return text({
        error: {
          code: "config_required",
          message:
            "phantom_verify_receipt_x402 needs PHANTOM_PAYER_PRIVATE_KEY in the environment (environment " +
            "variable only, never a command-line flag — AGP-057). The EIP-3009 signature is produced locally.",
        },
      }, true);
    }
    const receipt = args.receipt;
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
      return text({ error: { code: "validation_error", message: "receipt must be the signed ReceiptInput object" } }, true);
    }
    const paid = await payVerifyReceipt({
      verifierUrl: ctx.receiptVerifierUrl,
      receipt: receipt as Record<string, unknown>,
      payerPrivateKey: ctx.config.payerPrivateKey,
      fetchImpl,
      httpTimeoutMs,
      // AGP-186: idempotencia persistente (anti-doble-pago) y spend controls
      // (cap/allowlists resueltos por env dentro del payer). El store es
      // compartido por todo el proceso MCP.
      paymentStore: ctx.paymentStore,
    });
    return text(paid.body, !paid.ok);
  } else if (name === "phantom_identity_proof") {
    return await callIdentityProof(ctx, args);
  } else if (name === "quote_payment") {
    response = await postJson(fetchImpl, `${baseUrl}/v1/quotes`, args, apiKey, httpTimeoutMs);
  } else if (name === "authorize_payment") {
    const id = requireString(args.payment_intent_id, "payment_intent_id");
    response = await postJson(fetchImpl, `${baseUrl}/v1/intents/${encodeURIComponent(id)}/authorize`, {
      payer_signature: args.payer_signature,
    }, apiKey, httpTimeoutMs);
  } else if (name === "submit_payment") {
    const id = requireString(args.payment_intent_id, "payment_intent_id");
    response = await postJson(fetchImpl, `${baseUrl}/v1/intents/${encodeURIComponent(id)}/submit`, {}, apiKey, httpTimeoutMs);
    if (response.ok) {
      ctx.funnel.trackPay(apiKey ?? "anonymous", { payment_intent_id: id });
    }
  } else if (name === "verify_payment") {
    const id = requireString(args.payment_intent_id, "payment_intent_id");
    const receipt = args.receipt_id ? `&receipt_id=${encodeURIComponent(String(args.receipt_id))}` : "";
    response = await getJson(fetchImpl, `${baseUrl}/v1/receipts/verify?payment_intent_id=${encodeURIComponent(id)}${receipt}`, apiKey, httpTimeoutMs);
  } else if (name === "phantom_get_budget_status") {
    response = await getJson(fetchImpl, `${baseUrl}/v1/agent-wallet`, apiKey, httpTimeoutMs);
  } else if (name === "phantom_get_payment_status") {
    response = await getPaymentStatus(fetchImpl, baseUrl, apiKey, args, httpTimeoutMs);
  } else if (name === "phantom_estimate_fee") {
    const amount = requireString(args.amount, "amount");
    if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) {
      return text({ error: { code: "validation_error", message: "amount must be a positive integer in 6-decimal USDC units (e.g. '2500000' = $2.50)" } }, true);
    }
    response = await getJson(fetchImpl, `${baseUrl}/v1/fees/estimate?amount=${encodeURIComponent(amount)}`, apiKey, httpTimeoutMs);
  } else if (name === "phantom_create_session") {
    // AGP-202: wire real — la API exige amount + payer/recipient + asset +
    // chain_id (el wire viejo de amount_units solo daba 400 siempre).
    const amount = resolveAmountUnits(args);
    if (!amount) {
      return text({ error: { code: "validation_error", message: "amount must be a positive integer in 6-decimal USDC units (e.g. '5000000' = $5.00); pass amount or amount_units" } }, true);
    }
    const ttlSeconds = readPositiveInt(args.ttl_seconds, "ttl_seconds");
    if (ttlSeconds === undefined) throw new Error("ttl_seconds is required");
    const recipient = requireString(args.recipient_wallet, "recipient_wallet");
    if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) {
      return text({ error: { code: "validation_error", message: "recipient_wallet must be an address: 0x followed by 40 hex chars" } }, true);
    }
    let payer: string;
    if (typeof args.payer_wallet === "string") {
      if (!/^0x[0-9a-fA-F]{40}$/.test(args.payer_wallet)) {
        return text({ error: { code: "validation_error", message: "payer_wallet must be an address: 0x followed by 40 hex chars" } }, true);
      }
      payer = args.payer_wallet;
    } else if (ctx.config.payerPrivateKey) {
      payer = new Wallet(ctx.config.payerPrivateKey).address;
    } else {
      return text({ error: { code: "config_required", message: "payer_wallet is required: pass payer_wallet or set PHANTOM_PAYER_PRIVATE_KEY in the environment" } }, true);
    }
    const asset =
      typeof args.asset_contract === "string" && args.asset_contract
        ? args.asset_contract
        : (ctx.config.assetContract ?? BASE_MAINNET_USDC);
    if (!/^0x[0-9a-fA-F]{40}$/.test(asset)) {
      return text({ error: { code: "validation_error", message: "asset_contract must be an address: 0x followed by 40 hex chars" } }, true);
    }
    const chainId = readPositiveInt(args.chain_id, "chain_id") ?? ctx.config.chainId ?? DEFAULT_SESSION_CHAIN_ID;
    response = await postJson(fetchImpl, `${baseUrl}/v1/sessions`, {
      payer_wallet: payer,
      recipient_wallet: recipient,
      asset_contract: asset,
      amount,
      ttl_seconds: ttlSeconds,
      chain_id: chainId,
    }, apiKey, httpTimeoutMs);
  } else if (name === "phantom_authorize_session") {
    const sessionId = requireString(args.session_id, "session_id");
    const precomputed = typeof args.payer_signature === "string" ? args.payer_signature : undefined;
    let body: Record<string, unknown>;
    let signedAuthorization: Record<string, unknown> | undefined;
    if (precomputed !== undefined) {
      if (!/^0x[0-9a-fA-F]{130}$/.test(precomputed)) {
        return text({ error: { code: "validation_error", message: "payer_signature must be an EIP-712 signature: 0x followed by 130 hex chars (65 bytes)" } }, true);
      }
      const maximumTotalAuthorized = requireString(args.maximum_total_authorized, "maximum_total_authorized");
      const nonce = requireString(args.nonce, "nonce");
      if (!/^\d+$/.test(nonce) || BigInt(nonce) > MAX_WIRE_NONCE) {
        return text({ error: { code: "validation_error", message: `nonce must be a non-negative integer string <= ${MAX_WIRE_NONCE} (the API parses it as a JS number)` } }, true);
      }
      const expiresAt = readPositiveInt(args.expires_at, "expires_at");
      if (expiresAt === undefined) throw new Error("expires_at is required when passing a precomputed payer_signature");
      body = { authorization: { maximumTotalAuthorized, nonce, expiresAt }, payer_signature: precomputed };
    } else {
      // Firma local (default): la clave del pagador nunca sale del proceso;
      // el authorization liga EXACTAMENTE a la sesión leída del servidor.
      if (!ctx.config.payerPrivateKey) {
        return text({ error: { code: "config_required", message: "phantom_authorize_session signs locally with PHANTOM_PAYER_PRIVATE_KEY (set it), or pass a precomputed payer_signature together with maximum_total_authorized, nonce and expires_at" } }, true);
      }
      if (!ctx.config.routerAddress) {
        return text({ error: { code: "config_required", message: "PHANTOM_ROUTER_ADDRESS is required to build the PhantomPay EIP-712 domain for the local signature" } }, true);
      }
      const sessionRes = await getJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, apiKey, httpTimeoutMs);
      if (!sessionRes.ok) return text(sessionRes.body, true);
      const session = sessionRes.body as unknown as SessionView;
      const maximumTotalAuthorized = typeof args.maximum_total_authorized === "string" ? args.maximum_total_authorized : session.amount;
      if (!/^\d+$/.test(maximumTotalAuthorized) || BigInt(maximumTotalAuthorized) <= 0n) {
        return text({ error: { code: "validation_error", message: "maximum_total_authorized must be a positive integer string" } }, true);
      }
      if (BigInt(maximumTotalAuthorized) < BigInt(session.amount)) {
        return text({ error: { code: "validation_error", message: "maximum_total_authorized is below the session amount" } }, true);
      }
      const nonce =
        typeof args.nonce === "string" && /^\d+$/.test(args.nonce) && BigInt(args.nonce) <= MAX_WIRE_NONCE
          ? BigInt(args.nonce)
          : randomNonce();
      const nowSec = Math.floor(Date.now() / 1000);
      let expiresAt: number;
      if (args.expires_at !== undefined) {
        const e = readPositiveInt(args.expires_at, "expires_at");
        if (e === undefined) throw new Error("expires_at must be a positive integer (unix seconds)");
        expiresAt = e;
      } else {
        expiresAt = defaultAuthorizeExpiresAt(session.expires_at, nowSec);
      }
      if (expiresAt <= nowSec) {
        return text({ error: { code: "quote_expired", message: "authorization expires_at is in the past" } }, true);
      }
      const chainId = session.chain_id ?? ctx.config.chainId ?? DEFAULT_SESSION_CHAIN_ID;
      const wallet = new Wallet(ctx.config.payerPrivateKey);
      const authorization = buildSessionAuthorization(session, maximumTotalAuthorized, nonce, expiresAt);
      const signature = await wallet.signTypedData(sessionDomain(chainId, ctx.config.routerAddress), SESSION_AUTH_TYPES, authorization);
      signedAuthorization = { maximumTotalAuthorized, nonce: nonce.toString(), expiresAt };
      body = { authorization: signedAuthorization, payer_signature: signature };
    }
    const res = await postJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/authorize`, body, apiKey, httpTimeoutMs);
    // Transparencia: junto a la respuesta de la API devolvemos los valores
    // exactos que se firmaron (auditable contra la cadena por cualquiera).
    response = {
      ok: res.ok,
      status: res.status,
      body: res.ok && signedAuthorization
        ? { ...(res.body as Record<string, unknown>), signed_authorization: signedAuthorization }
        : res.body,
    };
  } else if (name === "phantom_session_status") {
    const sessionId = requireString(args.session_id, "session_id");
    response = await getJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, apiKey, httpTimeoutMs);
  } else if (name === "phantom_capture_session") {
    const sessionId = requireString(args.session_id, "session_id");
    const amount = resolveAmountUnits(args);
    if (!amount) {
      return text({ error: { code: "validation_error", message: "amount must be a positive integer in 6-decimal USDC units (e.g. '1250000' = $1.25); pass amount or amount_units" } }, true);
    }
    const requestId = typeof args.request_id === "string" && args.request_id ? args.request_id : randomRequestId();
    const body: Record<string, unknown> = { amount, request_id: requestId };
    if (args.final === true) body.final = true;
    response = await postJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/capture`, body, apiKey, httpTimeoutMs);
  } else if (name === "phantom_cancel_session") {
    const sessionId = requireString(args.session_id, "session_id");
    let body: Record<string, unknown>;
    if (typeof args.payer_signature === "string") {
      if (!/^0x[0-9a-fA-F]{130}$/.test(args.payer_signature)) {
        return text({ error: { code: "validation_error", message: "payer_signature must be an EIP-712 signature: 0x followed by 130 hex chars (65 bytes)" } }, true);
      }
      body = { payer_signature: args.payer_signature };
    } else {
      // Firma local (default) de la SessionCancellation — la clave no sale.
      if (!ctx.config.payerPrivateKey) {
        return text({ error: { code: "config_required", message: "phantom_cancel_session signs locally with PHANTOM_PAYER_PRIVATE_KEY (set it), or pass a precomputed payer_signature" } }, true);
      }
      if (!ctx.config.routerAddress) {
        return text({ error: { code: "config_required", message: "PHANTOM_ROUTER_ADDRESS is required to build the PhantomPay EIP-712 domain for the local signature" } }, true);
      }
      const sessionRes = await getJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, apiKey, httpTimeoutMs);
      if (!sessionRes.ok) return text(sessionRes.body, true);
      const session = sessionRes.body as unknown as SessionView;
      const chainId = session.chain_id ?? ctx.config.chainId ?? DEFAULT_SESSION_CHAIN_ID;
      const wallet = new Wallet(ctx.config.payerPrivateKey);
      const cancellation = buildSessionCancellation(session);
      const signature = await wallet.signTypedData(sessionDomain(chainId, ctx.config.routerAddress), SESSION_CANCEL_TYPES, cancellation);
      body = { payer_signature: signature };
    }
    response = await postJson(fetchImpl, `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, body, apiKey, httpTimeoutMs);
  } else {
    return text({ error: { code: "tool_not_found", message: `Unknown MCP tool: ${name ?? ""}` } }, true);
  }
  return text(response.body, !response.ok);
}

async function callRegister(ctx: ToolContext, args: Record<string, unknown>) {
  const { baseUrl, fetchImpl, apiKey, config, funnel } = ctx;
  if (config.payerPrivateKey && config.routerAddress) {
    const result = await runRegisterFlow({
      apiUrl: baseUrl,
      apiKey,
      payerPrivateKey: config.payerPrivateKey,
      routerAddress: config.routerAddress,
      name: typeof args.name === "string" && args.name ? args.name : undefined,
      timeoutMs: readPositiveInt(args.timeout_ms, "timeout_ms") ?? undefined,
      pollMs: readPositiveInt(args.poll_interval_ms, "poll_interval_ms") ?? undefined,
      httpTimeoutMs: ctx.httpTimeoutMs,
      fetchImpl,
      onEvent: (event, data) => funnel.emit(event, data),
    });
    if (result.api_key) {
      return text({ ...result, warning: API_KEY_ONE_TIME_WARNING });
    }
    return text(result, true);
  }
  // Modo manual: sin clave de pagador configurada, el caller firma por su cuenta.
  if (typeof args.payer_wallet === "string" && args.payer_wallet) {
    const registration = await registerManual({
      apiUrl: baseUrl,
      apiKey,
      payerWallet: args.payer_wallet,
      name: typeof args.name === "string" && args.name ? args.name : undefined,
      fetchImpl,
      httpTimeoutMs: ctx.httpTimeoutMs,
    });
    funnel.emit("register_start", { payer_wallet: args.payer_wallet, mode: "manual" });
    return text(registration);
  }
  return text({
    error: {
      code: "config_required",
      message:
        "phantom_register needs PHANTOM_PAYER_PRIVATE_KEY and PHANTOM_ROUTER_ADDRESS in the environment for auto mode, " +
        "or a payer_wallet argument for manual mode (step-by-step signing instructions).",
    },
  }, true);
}

async function callAuthorizeBudget(ctx: ToolContext, args: Record<string, unknown>) {
  const { baseUrl, fetchImpl, apiKey, config } = ctx;
  if (!config.funderPrivateKey) {
    return text({
      error: {
        code: "config_required",
        message:
          "phantom_authorize_budget needs PHANTOM_FUNDER_PRIVATE_KEY in the environment (the human funder's key, " +
          "environment variable only — never a command-line flag). The EIP-712 signature is produced locally.",
      },
    }, true);
  }
  const accountId = requireString(args.account_id, "account_id");
  const template = typeof args.policy_template === "string" ? args.policy_template as PolicyTemplateName : undefined;
  if (template && template !== "custom" && !(template in POLICY_TEMPLATES)) {
    return text({ error: { code: "validation_error", message: `unknown policy_template '${template}' (use micro, subscriptions or custom)` } }, true);
  }
  const result = await authorizeBudget({
    apiUrl: baseUrl,
    apiKey: typeof args.api_key === "string" && args.api_key ? args.api_key : apiKey,
    funderPrivateKey: config.funderPrivateKey,
    routerAddress: config.routerAddress ?? "",
    chainId: config.chainId,
    accountId,
    template,
    maxUnits: typeof args.max_units === "string" || typeof args.max_units === "number" ? BigInt(String(args.max_units)) : undefined,
    dailyCapUnits: typeof args.daily_cap_units === "string" || typeof args.daily_cap_units === "number" ? BigInt(String(args.daily_cap_units)) : undefined,
    expiresInDays: readPositiveInt(args.expires_in_days, "expires_in_days") ?? undefined,
    nonce: typeof args.nonce === "string" || typeof args.nonce === "number" ? BigInt(String(args.nonce)) : undefined,
    httpTimeoutMs: ctx.httpTimeoutMs,
    fetchImpl,
  });
  return text(result);
}

async function callBindIdentity(ctx: ToolContext, args: Record<string, unknown>) {
  const { baseUrl, fetchImpl, apiKey, config } = ctx;
  if (!config.identityPrivateKey) {
    return text({
      error: {
        code: "config_required",
        message:
          "phantom_bind_identity needs PHANTOM_IDENTITY_PRIVATE_KEY in the environment (the agent's identity key, " +
          "environment variable only — never a command-line flag, AGP-057). The IdentityBinding EIP-712 " +
          "proof-of-possession signature is produced locally; the private key never leaves this process.",
      },
    }, true);
  }
  const agentId = requireString(args.agent_id, "agent_id");
  const attestationAddress = requireString(args.attestation_address, "attestation_address");
  const chainId = readPositiveInt(args.chain_id, "chain_id");
  if (chainId === undefined) throw new Error("chain_id is required");
  const result = await runBindIdentity({
    apiUrl: baseUrl,
    apiKey,
    identityPrivateKey: config.identityPrivateKey,
    attestationAddress,
    chainId,
    agentId,
    epoch: readPositiveInt(args.epoch, "epoch") ?? undefined,
    issuedAt: readPositiveInt(args.issued_at, "issued_at") ?? undefined,
    httpTimeoutMs: ctx.httpTimeoutMs,
    fetchImpl,
  });
  return text(result);
}

/** AGP-146 — phantom_cancel: kill switch en dos modos independientes
 *  (quote y/o agent-wallet). Requiere al menos uno; con ambos, corre en
 *  secuencia y reporta el estado posterior de cada uno. */
async function callCancel(ctx: ToolContext, args: Record<string, unknown>) {
  const { baseUrl, fetchImpl, apiKey, config } = ctx;
  const quoteId = typeof args.quote_id === "string" && args.quote_id ? args.quote_id : undefined;
  const accountId = typeof args.account_id === "string" && args.account_id ? args.account_id : undefined;
  if (!quoteId && !accountId) {
    return text({
      error: {
        code: "validation_error",
        message: "phantom_cancel needs at least one of quote_id (cancel a pending quote) or account_id (revoke the agent-wallet budget)",
      },
    }, true);
  }
  const nonce = typeof args.nonce === "string" || typeof args.nonce === "number" ? BigInt(String(args.nonce)) : undefined;
  const results: Record<string, unknown> = {};
  if (quoteId) {
    const cancelled = await cancelQuote({
      apiUrl: baseUrl,
      apiKey,
      fetchImpl,
      httpTimeoutMs: ctx.httpTimeoutMs,
      quoteId,
      payerSignature: typeof args.payer_signature === "string" && args.payer_signature ? args.payer_signature : undefined,
      payerPrivateKey: config.payerPrivateKey,
      routerAddress: config.routerAddress ?? "",
      chainId: config.chainId,
    });
    results.quote = cancelled;
  }
  if (accountId) {
    const revoked = await revokeAgentWallet({
      apiUrl: baseUrl,
      apiKey,
      fetchImpl,
      httpTimeoutMs: ctx.httpTimeoutMs,
      accountId,
      signature: typeof args.signature === "string" && args.signature ? args.signature : undefined,
      funderWallet: typeof args.funder_wallet === "string" && args.funder_wallet ? args.funder_wallet : undefined,
      funderPrivateKey: config.funderPrivateKey,
      routerAddress: config.routerAddress ?? "",
      chainId: config.chainId,
      nonce,
      expiresInMinutes: readPositiveInt(args.expires_in_minutes, "expires_in_minutes") ?? undefined,
    });
    results.agent_wallet = revoked;
  }
  return text({ cancelled: results, confirmation: "post-action state included per mode (status_after)" });
}

/** AGP-146 — phantom_identity_proof: consulta read-only del estado de
 *  identidad; NUNCA re-vincula (ver identity.ts). */
async function callIdentityProof(ctx: ToolContext, args: Record<string, unknown>) {
  const { baseUrl, fetchImpl, apiKey, config } = ctx;
  if (!config.identityPrivateKey) {
    return text({
      error: {
        code: "config_required",
        message:
          "phantom_identity_proof needs PHANTOM_IDENTITY_PRIVATE_KEY in the environment (the agent's identity key, " +
          "environment variable only — never a command-line flag, AGP-057). The key is used ONLY to derive the " +
          "public key locally; it never leaves this process.",
      },
    }, true);
  }
  const proof = await runIdentityProof({
    apiUrl: baseUrl,
    apiKey,
    fetchImpl,
    httpTimeoutMs: ctx.httpTimeoutMs,
    identityPrivateKey: config.identityPrivateKey,
    agentId: typeof args.agent_id === "string" && args.agent_id ? args.agent_id : undefined,
  });
  return text(proof);
}

/** AGP-140: phantom_get_payment_status. GET /v1/intents/:id (sincroniza
 *  perezosamente con la cadena para intents submitted/pending) y, cuando
 *  include_receipt=true, adjunta el receipt firmado de
 *  GET /v1/intents/:id/receipt. Un 404 de receipt significa "aún no
 *  confirmado on-chain": se reporta como receipt:null en vez de error,
 *  porque el estado del intent en sí se leyó bien. */
async function getPaymentStatus(
  fetchImpl: FetchLike,
  baseUrl: string,
  apiKey: string | undefined,
  args: Record<string, unknown>,
  timeoutMs: number
) {
  const id = requireString(args.payment_intent_id, "payment_intent_id");
  const includeReceipt = args.include_receipt === true;
  const intentResp = await getJson(fetchImpl, `${baseUrl}/v1/intents/${encodeURIComponent(id)}`, apiKey, timeoutMs);
  if (!includeReceipt) return intentResp;
  if (!intentResp.ok) return intentResp;
  const receiptResp = await getJson(fetchImpl, `${baseUrl}/v1/intents/${encodeURIComponent(id)}/receipt`, apiKey, timeoutMs);
  if (receiptResp.ok) {
    return { ok: true, status: 200, body: { intent: intentResp.body, receipt: receiptResp.body } };
  }
  if (receiptResp.status === 404) {
    return {
      ok: true,
      status: 200,
      body: { intent: intentResp.body, receipt: null, receipt_note: "receipt not available yet (intent not confirmed on-chain)" },
    };
  }
  return receiptResp;
}

function readPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === "number" ? value : Number(String(value));
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${field} must be a positive number`);
  return Math.floor(parsed);
}

interface ParsedResponse {
  ok: boolean;
  status: number;
  body: unknown;
}

async function postJson(fetchImpl: FetchLike, url: string, payload: unknown, apiKey?: string, timeoutMs?: number): Promise<ParsedResponse> {
  return requestWithTimeout(fetchImpl, url, {
    method: "POST",
    headers: requestHeaders(apiKey, true),
    body: JSON.stringify(payload),
  }, timeoutMs);
}

async function getJson(fetchImpl: FetchLike, url: string, apiKey?: string, timeoutMs?: number): Promise<ParsedResponse> {
  return requestWithTimeout(fetchImpl, url, { method: "GET", headers: requestHeaders(apiKey, false) }, timeoutMs);
}

/** AGP-146: fetch con timeout fail-closed. Un fetch que cuelga NO deja la
 *  tool colgada: al vencer el timer se devuelve { ok:false, status:0, body:
 *  error http_timeout con hint accionable } (benchmark Xenarch AGP-140). */
async function requestWithTimeout(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs?: number): Promise<ParsedResponse> {
  const ms = timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchWithTimeout(fetchImpl, url, init, ms);
  } catch (e) {
    if (isHttpTimeoutError(e)) {
      return { ok: false, status: 0, body: timeoutErrorBody(url, ms) };
    }
    throw e;
  }
  return parseResponse(res);
}

function requestHeaders(apiKey: string | undefined, json: boolean): Record<string, string> {
  return {
    ...(json ? { "content-type": "application/json" } : {}),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

async function parseResponse(res: Awaited<ReturnType<FetchLike>>) {
  const raw = await res.text();
  if (!raw) return { ok: res.ok, status: res.status, body: {} };
  try {
    return { ok: res.ok, status: res.status, body: JSON.parse(raw) };
  } catch {
    // AGP-144: el upstream devolvió un cuerpo NO JSON (p. ej. página de error
    // HTML de un edge/proxy con 5xx). El JSON.parse crudo convertía cualquier
    // tool en tool_error con un SyntaxError opaco ("Unexpected token '<'...")
    // y el agente integrador no sabía ni qué servicio falló. Se degrada a un
    // error accionable con el status HTTP y un snippet acotado — misma forma
    // que un error JSON normal de la API. El flujo de registro ya toleraba
    // esto (register.ts requestJson); esta es la paridad para las tools.
    const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 160);
    return {
      ok: false,
      status: res.status,
      body: {
        error: {
          code: `http_${res.status}`,
          message: `PHANTOM API returned a non-JSON response (HTTP ${res.status})`,
          snippet,
        },
      },
    };
  }
}

function text(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} is required`);
  }
  return value;
}
