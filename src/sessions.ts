// AGP-202: helpers de las tools de sesiones MPP — wire REAL de
// apps/api/src/sessions.ts (AGP-153). El bug que este módulo corrige: las
// tools de 0.5.x enviaban amount_units sin partes ni asset, y authorize/cancel
// sin el objeto authorization/cancellation que la API exige — siempre 400.
//
// Mirror EXACTO (mismo esquema, mismo dominio PhantomPay) del lado servidor:
// - SessionAuthorization {sessionId, payer, recipient, token,
//   maximumTotalAuthorized, nonce, expiresAt}
// - SessionCancellation {sessionId, payer}
// - sessionId bytes32 = keccak256(utf8(session_id)) (sessionIdToBytes32)
// - dominio {name: "PhantomPay", version: "1", chainId, verifyingContract:
//   routerAddress}
import { randomBytes } from "node:crypto";
import { keccak256, toUtf8Bytes, verifyTypedData, type TypedDataDomain } from "ethers";

export const DEFAULT_SESSION_CHAIN_ID = 8453;
/** USDC nativo de Circle en Base mainnet (default cuando no hay override). */
export const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** TTL por defecto de la autorización firmada (1 h): suficiente para que el
 *  vendedor capture, corto para limitar la ventana de riesgo. NUNCA más
 *  larga que la propia sesión (el server lo rechaza). */
export const AUTHORIZE_DEFAULT_TTL_SECONDS = 3600;

export const SESSION_AUTH_TYPES = {
  SessionAuthorization: [
    { name: "sessionId", type: "bytes32" },
    { name: "payer", type: "address" },
    { name: "recipient", type: "address" },
    { name: "token", type: "address" },
    { name: "maximumTotalAuthorized", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "expiresAt", type: "uint64" },
  ],
};

export const SESSION_CANCEL_TYPES = {
  SessionCancellation: [
    { name: "sessionId", type: "bytes32" },
    { name: "payer", type: "address" },
  ],
};

export function sessionIdToBytes32(id: string): string {
  return keccak256(toUtf8Bytes(id));
}

export function sessionDomain(chainId: number, routerAddress: string): TypedDataDomain {
  return { name: "PhantomPay", version: "1", chainId, verifyingContract: routerAddress };
}

/** Vista mínima de sesión que usa la API (publicSessionView). */
export interface SessionView {
  session_id: string;
  payer_wallet: string;
  recipient_wallet: string;
  asset_contract: string;
  chain_id?: number;
  amount: string;
  state?: string;
  expires_at?: string;
}

export function buildSessionAuthorization(
  session: SessionView,
  maximumTotalAuthorized: string,
  nonce: bigint,
  expiresAt: number
): Record<string, unknown> {
  return {
    sessionId: sessionIdToBytes32(session.session_id),
    payer: session.payer_wallet,
    recipient: session.recipient_wallet,
    token: session.asset_contract,
    maximumTotalAuthorized,
    nonce,
    expiresAt,
  };
}

export function buildSessionCancellation(session: SessionView): Record<string, unknown> {
  return { sessionId: sessionIdToBytes32(session.session_id), payer: session.payer_wallet };
}

/** Verificación local (tests + auditoría): recupera el firmante. */
export function recoverSessionAuthorizationSigner(
  auth: Record<string, unknown>,
  signature: string,
  domain: TypedDataDomain
): string {
  return verifyTypedData(domain, SESSION_AUTH_TYPES as never, auth as never, signature);
}

/** amount con doble nombre aceptado (amount | amount_units) — validación
 *  fail-fast antes de tocar red. Devuelve null si no hay monto usable. */
export function resolveAmountUnits(args: Record<string, unknown>): string | null {
  const raw = args.amount ?? args.amount_units;
  if (typeof raw !== "string") return null;
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) return null;
  return raw;
}

/** Nonce aleatorio para la autorización. LÍMITE DEL WIRE: la API parsea
 *  nonce con Number() (apps/api/src/sessions.ts) y un uint256 completo pierde
 *  precisión → verifyTypedData lanza → 401. Por eso el nonce del cliente
 *  vive en rango seguro (< 2^48): la unicidad real la da sessionId (bytes32)
 *  ligado en el mismo struct. Hallado con dinero real vía API prod 2026-12-25
 *  (AGP-202, OR-003). */
export function randomNonce(): bigint {
  return BigInt(`0x${randomBytes(6).toString("hex")}`);
}

export const MAX_WIRE_NONCE = (1n << 53n) - 1n;

export function randomRequestId(): string {
  return `req_${randomBytes(8).toString("hex")}`;
}

/** Expiración de la autorización: por defecto now + AUTHORIZE_DEFAULT_TTL,
 *  SIEMPRE acotada por la expiración de la sesión menos 60 s de margen
 *  (el server rechaza expiresAt mayor a la TTL de la sesión). */
export function defaultAuthorizeExpiresAt(sessionExpiresAtIso: string | undefined, nowSec = Math.floor(Date.now() / 1000)): number {
  const cap = sessionExpiresAtIso ? Math.floor(new Date(sessionExpiresAtIso).getTime() / 1000) - 60 : Number.MAX_SAFE_INTEGER;
  return Math.min(nowSec + AUTHORIZE_DEFAULT_TTL_SECONDS, cap);
}
