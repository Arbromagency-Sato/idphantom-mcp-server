/**
 * AGP-146 — kill switch del agente (hallazgo del benchmark Xenarch AGP-140):
 * dos operaciones destructivas con firma EIP-712 LOCAL (las claves nunca
 * salen del proceso, invariante AGP-057):
 *
 * 1) Cancelación de un quote/pago pendiente: POST /v1/quotes/:id/cancel con
 *    { payer_signature } — EIP-712 PaymentCancellation { paymentIntentId,
 *    payer } firmado por la wallet pagadora. Espejo exacto de
 *    apps/api/src/signer.ts (CANCEL_TYPES / intentToCancel): el typehash y
 *    el dominio tienen que coincidir byte a byte o la API rechaza la firma.
 *
 * 2) Revocación de la agent-wallet autorizada: POST /v1/agent-wallet/revoke
 *    con { account_id, funder_wallet, nonce, expires_at, signature } —
 *    EIP-712 AgentWalletRevocation { accountId, funder, nonce, expiresAt }
 *    firmado por el funder humano. Después de revocar, remaining = 0 para
 *    gasto futuro (lo ya consumido no se toca — RW-1, AGP-045).
 */

import { ethers, type TypedDataField } from "ethers";
import { requestJson, jsonHeaders } from "./register";
import { phantomPayDomain } from "./register";

type FetchLike = (url: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}>;

/** Espejo de CANCEL_TYPES en apps/api/src/signer.ts. */
export const PAYMENT_CANCELLATION_TYPES = {
  PaymentCancellation: [
    { name: "paymentIntentId", type: "bytes32" },
    { name: "payer", type: "address" },
  ],
} satisfies Record<string, TypedDataField[]>;

/** Espejo de AGENT_WALLET_REVOKE_TYPES en apps/api/src/signer.ts. */
export const AGENT_WALLET_REVOCATION_TYPES = {
  AgentWalletRevocation: [
    { name: "accountId", type: "string" },
    { name: "funder", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "expiresAt", type: "uint64" },
  ],
} satisfies Record<string, TypedDataField[]>;

export interface CancelQuoteOptions {
  apiUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  /** AGP-146: timeout por request (default 15s). */
  httpTimeoutMs?: number;
  /** payment_intent_id (o id de quote) a cancelar. */
  quoteId: string;
  /** Firma EIP-712 precalculada (modo remoto sin clave local). */
  payerSignature?: string;
  /** Clave del pagador: firma local cuando no hay payer_signature. */
  payerPrivateKey?: string;
  /** Dirección del router PhantomPay: SOLO se usa para construir el dominio
   *  EIP-712 cuando se firma LOCALMENTE (sin payerSignature). Opcional cuando
   *  se paga payer_signature precalculada (AGP-171 H-4: antes era requerido
   *  sin efecto en esa rama). En la rama de firma local sigue siendo
   *  obligatorio y validado (EIP-55). */
  routerAddress?: string;
  chainId?: number;
}

export interface CancelQuoteResult {
  cancelled: unknown;
  quote_id: string;
  /** Estado posterior reportado por la API (transition → expired). */
  status_after: unknown;
}

/** Cancela un quote pendiente. Firma PaymentCancellation localmente con la
 *  clave del pagador (o usa payer_signature precalculada). */
export async function cancelQuote(options: CancelQuoteOptions): Promise<CancelQuoteResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const chainId = options.chainId ?? 8453;

  // El mensaje firmado usa payment_intent_id + payer_wallet del intent:
  // GET /v1/quotes/:id devuelve ambos (redactPublicIntent). Así no asumimos
  // que el id de ruta ES el payment_intent_id.
  const intent = await requestJson<{ payment_intent_id: string; payer_wallet: string }>(
    fetchImpl,
    `${baseUrl}/v1/quotes/${encodeURIComponent(options.quoteId)}`,
    { method: "GET", headers: options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : undefined },
    options.httpTimeoutMs
  );

  let payerSignature = options.payerSignature;
  if (!payerSignature) {
    if (!options.routerAddress || !ethers.isAddress(options.routerAddress)) {
      throw new Error("PHANTOM_ROUTER_ADDRESS is required (valid EVM address) to sign the cancellation");
    }
    const routerAddress = options.routerAddress;
    if (!options.payerPrivateKey) {
      throw new Error(
        "phantom_cancel(quote_id) needs either a payer_signature argument or PHANTOM_PAYER_PRIVATE_KEY " +
        "in the environment (environment variable only, never a command-line flag — AGP-057)"
      );
    }
    const wallet = new ethers.Wallet(options.payerPrivateKey);
    if (wallet.address.toLowerCase() !== intent.payer_wallet.toLowerCase()) {
      throw new Error(
        `PHANTOM_PAYER_PRIVATE_KEY derives ${wallet.address}, which does not match the quote payer ${intent.payer_wallet}`
      );
    }
    payerSignature = await wallet.signTypedData(
      phantomPayDomain(chainId, routerAddress),
      PAYMENT_CANCELLATION_TYPES as unknown as Record<string, TypedDataField[]>,
      {
        paymentIntentId: ethers.keccak256(ethers.toUtf8Bytes(intent.payment_intent_id)),
        payer: intent.payer_wallet,
      }
    );
  }

  const cancelled = await requestJson<Record<string, unknown>>(
    fetchImpl,
    `${baseUrl}/v1/quotes/${encodeURIComponent(options.quoteId)}/cancel`,
    {
      method: "POST",
      headers: jsonHeaders(options.apiKey),
      body: JSON.stringify({ payer_signature: payerSignature }),
    },
    options.httpTimeoutMs
  );
  return {
    cancelled,
    quote_id: options.quoteId,
    status_after: cancelled.status ?? (cancelled as { state?: unknown }).state ?? "expired",
  };
}

export interface RevokeAgentWalletOptions {
  apiUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  httpTimeoutMs?: number;
  accountId: string;
  /** Firma EIP-712 precalculada (modo remoto sin clave local). */
  signature?: string;
  /** funder_wallet explícito cuando se pasa signature sin clave local. */
  funderWallet?: string;
  /** Clave del funder humano: firma local cuando no hay signature. */
  funderPrivateKey?: string;
  /** Dirección del router PhantomPay: igual que en CancelQuoteOptions — solo
   *  se usa para el dominio EIP-712 de la firma LOCAL (sin `signature`).
   *  Opcional con signature precalculada (AGP-171 H-4). */
  routerAddress?: string;
  chainId?: number;
  /** Nonce anti-replay (default: timestamp en ms). */
  nonce?: bigint;
  /** Validez de la firma de revocación en minutos (default 15). */
  expiresInMinutes?: number;
}

export interface RevokeAgentWalletResult {
  revoked: unknown;
  account_id: string;
  /** Estado posterior reportado por la API. */
  status_after: unknown;
}

/** Revoca la agent-wallet de una cuenta. Firma AgentWalletRevocation
 *  localmente con la clave del funder (o usa signature precalculada). */
export async function revokeAgentWallet(options: RevokeAgentWalletOptions): Promise<RevokeAgentWalletResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const chainId = options.chainId ?? 8453;
  if (!options.accountId || typeof options.accountId !== "string") {
    throw new Error("account_id is required (the account whose agent-wallet will be revoked)");
  }
  const validityMinutes = options.expiresInMinutes ?? 15;
  if (!Number.isInteger(validityMinutes) || validityMinutes <= 0 || validityMinutes > 60) {
    throw new Error("expires_in_minutes must be an integer between 1 and 60");
  }
  const nonce = options.nonce ?? BigInt(Date.now());
  const expiresAtMs = Date.now() + validityMinutes * 60_000;
  const expiresAt = Math.floor(expiresAtMs / 1000);

  let signature = options.signature;
  let funderWallet: string;
  if (signature) {
    if (options.funderPrivateKey) {
      funderWallet = new ethers.Wallet(options.funderPrivateKey).address;
      // AGP-171 H-4: si se pasan AMBOS y difieren, antes ganaba la clave en
      // silencio — ahora se rechaza exigiendo una sola fuente de verdad.
      if (options.funderWallet && ethers.isAddress(options.funderWallet) &&
          options.funderWallet.toLowerCase() !== funderWallet.toLowerCase()) {
        throw new Error(
          "funder_wallet does not match the address derived from PHANTOM_FUNDER_PRIVATE_KEY; " +
          "pass only one of them (the wallet is implicit in the key)"
        );
      }
    } else if (options.funderWallet && ethers.isAddress(options.funderWallet)) {
      funderWallet = options.funderWallet;
    } else {
      throw new Error("funder_wallet is required when passing a precomputed signature without PHANTOM_FUNDER_PRIVATE_KEY");
    }
  } else {
    if (!options.funderPrivateKey) {
      throw new Error(
        "phantom_cancel(account_id) needs either a signature argument or PHANTOM_FUNDER_PRIVATE_KEY " +
        "in the environment (environment variable only, never a command-line flag — AGP-057)"
      );
    }
    const wallet = new ethers.Wallet(options.funderPrivateKey);
    funderWallet = wallet.address;
    if (!options.routerAddress || !ethers.isAddress(options.routerAddress)) {
      throw new Error("PHANTOM_ROUTER_ADDRESS is required (valid EVM address) to sign the revocation");
    }
    const routerAddress = options.routerAddress;
    signature = await wallet.signTypedData(
      phantomPayDomain(chainId, routerAddress),
      AGENT_WALLET_REVOCATION_TYPES as unknown as Record<string, TypedDataField[]>,
      {
        accountId: options.accountId,
        funder: funderWallet,
        nonce: nonce.toString(),
        expiresAt,
      }
    );
  }

  const revoked = await requestJson<Record<string, unknown>>(
    fetchImpl,
    `${baseUrl}/v1/agent-wallet/revoke`,
    {
      method: "POST",
      headers: jsonHeaders(options.apiKey),
      body: JSON.stringify({
        account_id: options.accountId,
        funder_wallet: funderWallet,
        nonce: nonce.toString(),
        expires_at: new Date(expiresAtMs).toISOString(),
        signature,
      }),
    },
    options.httpTimeoutMs
  );
  return {
    revoked,
    account_id: options.accountId,
    status_after: revoked.status ?? "revoked",
  };
}
