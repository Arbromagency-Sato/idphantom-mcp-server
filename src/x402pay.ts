/**
 * AGP-162 — Payer x402 del cliente MCP para el endpoint de verificación de
 * receipts de terceros (POST {receiptVerifierUrl}/verify, precio $0.01 USDC).
 *
 * Flujo: POST /verify → 402 con challenge EIP-712 firmado (AGP-161) →
 * verificación fail-closed del challenge (verify402.ts) ANTES de firmar →
 * autorización EIP-3009 TransferWithAuthorization sobre el reto exacto →
 * reintento con header X-Payment (alias PAYMENT-SIGNATURE, lección AGP-085).
 *
 * Seguridad: la firma del reto se verifica siempre que el servidor la envíe;
 * si el 402 NO trae challenge, el env PHANTOM_402_STRICT (default true)
 * detiene el pago con "servidor sin firma: rehusado". NUNCA se firma el
 * EIP-3009 sin haber verificado el challenge (fail-closed ante MITM/tampering,
 * GAP-05 de agp157-stripe-mpp-deep.md).
 *
 * AGP-186 (benchmark Coinbase/x402, INFORME §1.1/§1.3/§4):
 *  - Idempotencia persistente: el intento (keyed por hash del payload) se
 *    guarda ANTES de firmar; timeout/red/5xx deja el intento 'pending' y un
 *    retry devuelve payment_outcome_unknown SIN re-firmar ("outcome
 *    desconocido ⇒ no re-firmar", UNKNOWN_X402_HINT). El confirmado se
 *    replaya tal cual (replayed: true) y el rechazado (4xx) se puede
 *    reintentar de cero. TTL 24 h, límite de entradas (payment-store.ts).
 *  - Spend controls ANTES de firmar (x402Client): cap default $1 por pago
 *    (override explícito o false para desactivar), allowlist de payTo y de
 *    activos por red (USDC Base por defecto) — violación = error estable
 *    (spend_limit_exceeded / payto_not_allowed / asset_not_allowed).
 * AGP-188 (challenges v2): el nonce del EIP-3009 se deriva del challengeId
 * del reto (keccak(challengeId, realm), patrón MPP) — binding pago↔reto, un
 * pago no sirve para otro reto — y la autorización se ajusta a la ventana
 * [validAfter, validBefore] firmada en el reto. Los challenges v1 (legacy)
 * siguen pagándose con nonce aleatorio y warning de deprecación (política en
 * docs/CHALLENGE-V2-COMPAT.md).
 * AGP-196 (H-187-A, cross-diff AGP-186↔AGP-187): un HTTP 200 NO basta para
 *  confirmar. El server puede responder 200 con estado NO TERMINAL
 *  (payment.settled === "pending" / receiptInputVerdict.withheld, settlement
 *  en vuelo con retryable: true). En ese caso: NO se cachea confirmed, NO se
 *  reporta paid:true y el intento queda 'pending' con el X-Payment firmado
 *  persistido (xPaymentHeader + awaitingSettlement) para que el retry REENVÍE
 *  el MISMO pago y reconcilie (nonce single-use: jamás un segundo cargo). El
 *  resultado lleva settled: "pending" para que el caller no reporte
 *  "verificado" a medias. paid:true exige settled === true Y receipt presente
 *  (o un body sin sección payment: semántica legacy AGP-162 de verifiers
 *  ajenos al estándar PHANTOM, intacta).
 */

import { ethers, type TypedDataField } from "ethers";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchWithTimeout,
  isHttpTimeoutError,
  timeoutErrorBody,
  type HttpFetchLike,
} from "./http";
import {
  assertPhantom402Challenge,
  assertPaymentBinding,
  derivePaymentNonce,
  PHANTOM402_DRIFT_BUFFER_SECONDS,
  type Phantom402Challenge,
  type Phantom402NonceCache,
  resolve402Strict,
  EXPECTED_402_SERVICE_SIGNER,
} from "./verify402";
// AGP-186 — idempotencia persistente anti-doble-pago + spend controls
// (patrones Coinbase/x402 del benchmark, ver payment-store.ts y
// spend-controls.ts).
import {
  computePaymentIntentKey,
  computePaymentScopeKey,
  MemoryPaymentStore,
  type PaymentIntentRecord,
  type PaymentStore,
} from "./payment-store";
import {
  evaluateSpendControls,
  resolveSpendControls,
  type SpendControlsOverrides,
} from "./spend-controls";

/** EIP-3009 TransferWithAuthorization (USDC) — igual que apps/api/src/x402payer.ts. */
export const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} satisfies Record<string, TypedDataField[]>;

/** Dominio del token para la firma EIP-3009 (USDC nativo en Base). */
const USDC_DOMAIN = { name: "USD Coin", version: "2" } as const;

/** chainId de producción (Base mainnet) — el único que el cliente MCP paga. */
export const X402_PAY_CHAIN_ID = 8453;

export interface X402PaymentRequirements {
  scheme: string;
  network: string; // eip155:8453
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
}

export interface PayVerifyOptions {
  /** Base URL del receipt verifier (default https://api.idphantom.com). */
  verifierUrl?: string;
  /** ReceiptInput firmado que se quiere verificar (body de POST /verify). */
  receipt: Record<string, unknown>;
  /** Clave del pagador (PHANTOM_PAYER_PRIVATE_KEY); solo firma local. */
  payerPrivateKey: string;
  fetchImpl?: HttpFetchLike;
  httpTimeoutMs?: number;
  /** Entorno (para PHANTOM_402_STRICT); default process.env. */
  env?: NodeJS.ProcessEnv;
  /** "ahora" en segundos unix — inyectable en tests. */
  now?: number;
  /** Signer esperado del challenge — inyectable en tests. */
  expectedSigner?: string;
  /** AGP-186: overrides explícitos de spend controls (ganan al env). */
  spendControls?: SpendControlsOverrides;
  /** AGP-186: store de idempotencia. Default: memoria del proceso; el
   *  servidor MCP inyecta el store persistido (PHANTOM_PAYMENT_STORE_PATH). */
  paymentStore?: PaymentStore;
  /** Cache de nonces consumidos (anti replay AGP-188) — inyectable en tests. */
  nonceCache?: Phantom402NonceCache;
}

export interface PayVerifyResult {
  ok: boolean;
  status: number;
  body: unknown;
  /** Pago realizado (reintento con X-Payment). */
  paid: boolean;
  /** Advertencia de modo no estricto (challenge ausente). */
  warning?: string;
  /** Dirección del pagador cuando se pagó. */
  payer?: string;
  /** AGP-186: resultado replayado desde el store (no hubo fetch ni firma). */
  replayed?: boolean;
  /** AGP-196: el verifier respondió estado NO TERMINAL (payment.settled
   *  "pending" / verdict withheld): el pago NO se confirma; el intento queda
   *  'pending' y el retry reenvía el MISMO X-Payment para reconciliar. */
  settled?: "pending";
}

/** AGP-186 — hint anti-doble-pago, patrón UNKNOWN_X402_HINT de Coinbase
 *  (agent-wallet.mjs:7695): el outcome del intento anterior es desconocido,
 *  el pago pudo salir; NO re-firmar: reconciliar primero. */
export const PAYMENT_OUTCOME_UNKNOWN_MESSAGE =
  "intento de pago previo con outcome desconocido (timeout, red o 5xx): la autorización pudo " +
  "enviarse y settlearse, así que NO se vuelve a firmar ni a enviar (riesgo de doble pago). " +
  "Reconcilia primero: espera ~1 minuto, consulta el estado del servicio y de la wallet, y " +
  "solo reintenta cuando el intento anterior haya expirado (TTL 24 h) o quede confirmado como fallido.";

/** Envelope de error canónico para las tools (misma forma que AGP-144). */
function errorBody(code: string, message: string, extra?: Record<string, unknown>) {
  return { error: { code, message, ...extra } };
}

/** Extrae los payment-requirements del envelope x402 v2 del 402. */
export function extractRequirements(body: unknown): X402PaymentRequirements | { error: string } {
  const envelope = body as {
    accepts?: Array<Partial<X402PaymentRequirements>>;
  } | null;
  const first = envelope?.accepts?.[0];
  if (!first || typeof first !== "object") {
    return { error: "reto 402 sin accepts[]" };
  }
  if (first.scheme !== undefined && first.scheme !== "exact") {
    return { error: `scheme ${first.scheme} no soportado` };
  }
  for (const field of ["network", "asset", "amount", "payTo"] as const) {
    if (typeof first[field] !== "string" || (first[field] as string).length === 0) {
      return { error: `reto 402 incompleto (accepts[0].${field} ausente)` };
    }
  }
  if (!/^eip155:\d+$/.test(first.network as string)) {
    return { error: `network ${first.network} inválida` };
  }
  if (!/^\d+$/.test(first.amount as string) || BigInt(first.amount as string) <= 0n) {
    return { error: `amount ${first.amount} inválido` };
  }
  if (!ethers.isAddress(first.payTo as string)) {
    return { error: `payTo ${first.payTo} no es address` };
  }
  if (!ethers.isAddress(first.asset as string)) {
    return { error: `asset ${first.asset} no es address` };
  }
  return {
    scheme: "exact",
    network: first.network as string,
    asset: first.asset as string,
    amount: first.amount as string,
    payTo: first.payTo as string,
    ...(first.maxTimeoutSeconds ? { maxTimeoutSeconds: Number(first.maxTimeoutSeconds) } : {}),
  };
}

/** Paga POST /verify del receipt verifier con verificación del reto 402.
 *  NUNCA firma el EIP-3009 sin challenge verificado (fail-closed). */
export async function payVerifyReceipt(options: PayVerifyOptions): Promise<PayVerifyResult> {
  const verifierUrl = (options.verifierUrl ?? "https://api.idphantom.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const strict = resolve402Strict(options.env);
  const resource = "POST /verify";
  const url = `${verifierUrl}/verify`;

  const wallet = new ethers.Wallet(options.payerPrivateKey);

  // 0) AGP-186 — idempotencia persistente ANTES de tocar la red: si este
  //    pagador ya intentó pagar ESTE receipt en ESTE recurso, el outcome
  //    previo manda (patrón Coinbase: idempotencyKey retenida antes del pago
  //    + "outcome desconocido ⇒ no re-firmar", UNKNOWN_X402_HINT). Ni un
  //    fetch, ni una firma, ni un envío: se reconcilia contra el intento
  //    persistido.
  const store = options.paymentStore ?? new MemoryPaymentStore();
  const scopeKey = computePaymentScopeKey({
    payer: wallet.address,
    method: "POST",
    url,
    receipt: options.receipt,
  });
  const scoped = store.getByScope(scopeKey);
  if (scoped && scoped.status !== "failed") {
    if (scoped.status === "confirmed" && scoped.result) {
      // Replay dentro de la ventana: mismo resultado original, sin fetch,
      // sin firma, sin nuevo cargo (agent-wallet.mjs: replayed/cached).
      return { ...(scoped.result as unknown as PayVerifyResult), replayed: true };
    }
    // AGP-196: pending con marca EXPLÍCITA de no-terminal del server (settled
    // "pending", retryable): el server pide reintentar con el MISMO X-Payment
    // — se reenvía el header firmado persistido, sin re-firmar. Un 'pending'
    // por timeout/red/5xx (sin marca) sigue siendo payment_outcome_unknown.
    if (scoped.awaitingSettlement && scoped.xPaymentHeader) {
      return await resumePendingPayment({
        url,
        receipt: options.receipt,
        xPaymentHeader: scoped.xPaymentHeader,
        fetchImpl,
        httpTimeoutMs,
        store,
        record: scoped,
        payer: wallet.address,
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
    }
    // "pending": la autorización pudo enviarse y settlearse. NO re-firmar.
    return {
      ok: false,
      status: 0,
      body: errorBody("payment_outcome_unknown", PAYMENT_OUTCOME_UNKNOWN_MESSAGE, {
        intent_key: scoped.key,
        since: scoped.createdAt,
      }),
      paid: false,
    };
  }
  // "failed" (o sin intento previo): se puede pagar de cero.

  // 0b) M-1 AEGIS — claim SINCRÓNICO del scope: cierra la carrera TOCTOU
  //     getByScope → primer await → put(pending). Sin awaits entre comprobar
  //     y reclamar: dos invocaciones concurrentes del mismo receipt en este
  //     proceso → una entra, la otra recibe payment_outcome_unknown sin
  //     firmar ni enviar nada. El claim se mantiene hasta que el intento
  //     'pending' queda persistido (try/finally de abajo): desde ahí el
  //     propio registro bloquea los retries.
  if (!store.tryClaim(scopeKey)) {
    return {
      ok: false,
      status: 0,
      body: errorBody(
        "payment_outcome_unknown",
        PAYMENT_OUTCOME_UNKNOWN_MESSAGE + " (hay un intento de pago EN CURSO para este receipt en este proceso; espera a que termine y reconcilia)",
        { intent_key: scoped?.key ?? null }
      ),
      paid: false,
    };
  }

  let warning: string | undefined;
  let asserted: ReturnType<typeof assertPhantom402Challenge> | undefined;
  let now = options.now ?? Math.floor(Date.now() / 1000);
  let nonce = "";
  // 1-7) Intento completo hasta persistir el intento 'pending'. El finally
  //      libera el claim tanto en el camino feliz (el registro ya guarda)
  //      como en los returns tempranos (timeout, reto malformado, spend
  //      controls, challenge inválido), para no bloquear el scope de por
  //      vida.
  try {
    // 1) Intento inicial: esperamos el 402 con el reto.
    let first: Awaited<ReturnType<HttpFetchLike>>;
    try {
      first = await fetchWithTimeout(fetchImpl, url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(options.receipt),
      }, httpTimeoutMs);
    } catch (e) {
      if (isHttpTimeoutError(e)) {
        return { ok: false, status: 0, body: timeoutErrorBody(e.url, e.timeoutMs), paid: false };
      }
      throw e;
    }

    // 200 directo: nada que pagar (no debería ocurrir en /verify; se tolera).
    if (first.ok) {
      return { ok: true, status: first.status, body: await parseJson(first), paid: false };
    }
    if (first.status !== 402) {
      return {
        ok: false,
        status: first.status,
        body: errorBody(`http_${first.status}`, `receipt verifier respondió HTTP ${first.status}`),
        paid: false,
      };
    }

    // 2) Parsear el reto.
    const challengeBody = await parseJson(first);
    const requirements = extractRequirements(challengeBody);
    if ("error" in requirements) {
      return {
        ok: false,
        status: 402,
        body: errorBody("challenge_malformed", requirements.error),
        paid: false,
      };
    }
    const challenge = (challengeBody as { challenge?: Phantom402Challenge }).challenge;

    // 3) AGP-186 — doble chequeo a nivel de intento exacto (reto incluido): si
    //    existe un registro para ESTOS requirements concreto, el alcance ya lo
    //    hubiera interceptado antes del fetch; esto cubre stores heredados sin
    //    índice de alcance.
    const intentKey = computePaymentIntentKey({
      payer: wallet.address,
      method: "POST",
      url,
      receipt: options.receipt,
      requirements,
    });
    const prior = store.get(intentKey);
    if (prior && prior.status !== "failed") {
      if (prior.status === "confirmed" && prior.result) {
        return { ...(prior.result as unknown as PayVerifyResult), replayed: true };
      }
      // AGP-196: mismo resume que en el chequeo de alcance (cubre stores
      // heredados sin índice de alcance).
      if (prior.awaitingSettlement && prior.xPaymentHeader) {
        return await resumePendingPayment({
          url,
          receipt: options.receipt,
          xPaymentHeader: prior.xPaymentHeader,
          fetchImpl,
          httpTimeoutMs,
          store,
          record: prior,
          payer: wallet.address,
          ...(options.now !== undefined ? { now: options.now } : {}),
        });
      }
      return {
        ok: false,
        status: 0,
        body: errorBody("payment_outcome_unknown", PAYMENT_OUTCOME_UNKNOWN_MESSAGE, {
          intent_key: intentKey,
          since: prior.createdAt,
        }),
        paid: false,
      };
    }

    // 4) AGP-186 — spend controls ANTES de firmar (patrón x402Client: los
    //    requisitos que violan controles se rechazan con error descriptivo).
    try {
      const controls = resolveSpendControls(options.env, options.spendControls);
      evaluateSpendControls(requirements, controls);
    } catch (e) {
      if (e instanceof Error && "code" in e && typeof (e as { code?: unknown }).code === "string") {
        const err = e as { code: string; message: string };
        return { ok: false, status: 402, body: errorBody(err.code, err.message), paid: false };
      }
      throw e;
    }

    // 5) AGP-162/188 — verificación del challenge ANTES de firmar (fail-closed).
    //    AGP-188: se inyecta la cache de nonces (mark anti replay tras la
    //    verificación exitosa, antes de cualquier envío) y se captura el
    //    resultado: para retos v2 alimenta el binding pago↔reto y la ventana
    //    de la autorización (paso 6); para v1 el warning de deprecación viaja
    //    en el resultado del pago.
    try {
      asserted = assertPhantom402Challenge(
        challenge,
        {
          resource,
          payTo: requirements.payTo,
          amount: requirements.amount,
          asset: requirements.asset,
        },
        {
          strict,
          expectedSigner: options.expectedSigner ?? EXPECTED_402_SERVICE_SIGNER,
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.nonceCache ? { nonceCache: options.nonceCache } : {}),
        }
      );
      if (!asserted.ok) warning = asserted.warning;
      else if (asserted.warning) warning = asserted.warning; // deprecación v1 (AGP-188)
    } catch (e) {
      const err = e as { code?: string; message?: string };
      return {
        ok: false,
        status: 402,
        body: errorBody(err.code ?? "challenge_verify_failed", err.message ?? String(e)),
        paid: false,
      };
    }

    // 6) AGP-188 — binding pago↔reto y ventana temporal (retos v2): el nonce
    //    del EIP-3009 deja de ser aleatorio y pasa a derivarse del
    //    challengeId (patrón MPP: keccak(challengeId, realm)): un pago
    //    ejecutado para un reto NO sirve para otro, aunque amount/payTo
    //    coincidan. La autorización debe caber en la ventana [validAfter,
    //    validBefore] que el servidor firmó en el reto (con el margen anti
    //    clock-drift de la verificación ya aplicado en verify402). Retos v1
    //    (legacy): nonce aleatorio SIN binding, con el warning de
    //    deprecación ya propagado (docs/CHALLENGE-V2-COMPAT.md).
    //    Todo ANTES de persistir el intento 'pending': el registro guarda el
    //    nonce FINAL, y un fallo aquí (ventana sin hueco, binding roto) deja
    //    el scope libre para reintentar de cero — nada se firmó ni envió, el
    //    outcome NO es desconocido.
    now = options.now ?? Math.floor(Date.now() / 1000);
    const timeout = Math.min(requirements.maxTimeoutSeconds ?? 300, 600);
    nonce = ethers.hexlify(ethers.randomBytes(32));
    // Alias (var = ámbito de función) para el tramo posterior al try/finally.
    var requirementsRef = requirements;
    var intentKeyRef = intentKey;
    var priorRef = prior;
    var authorization = {
      from: wallet.address,
      to: requirements.payTo,
      value: requirements.amount,
      validAfter: String(now - 60),
      validBefore: String(now + timeout),
      nonce,
    };
    if (asserted?.ok && asserted.version === 2 && asserted.challengeId) {
      const drift = BigInt(PHANTOM402_DRIFT_BUFFER_SECONDS);
      const window = asserted.paymentWindow;
      const windowAfter = window ? BigInt(window.validAfter) : BigInt(now) - drift;
      const windowBefore = window ? BigInt(window.validBefore) : BigInt(now + timeout);
      const authValidAfter = BigInt(now) - drift > windowAfter ? BigInt(now) - drift : windowAfter;
      const localValidBefore = BigInt(now + timeout);
      const authValidBefore = localValidBefore < windowBefore ? localValidBefore : windowBefore;
      if (authValidAfter >= authValidBefore) {
        return {
          ok: false,
          status: 402,
          body: errorBody(
            "challenge_expired",
            "reto 402 v2: la ventana de pago firmada no admite una autorización válida ahora — pedí un reto nuevo"
          ),
          paid: false,
          ...(warning ? { warning } : {}),
        };
      }
      authorization.validAfter = authValidAfter.toString();
      authorization.validBefore = authValidBefore.toString();
      authorization.nonce = derivePaymentNonce(asserted.challengeId);
      nonce = authorization.nonce; // el registro 'pending' guarda el nonce final
      // Defensa en profundidad: el nonce construido debe verificar el binding.
      try {
        assertPaymentBinding(authorization, asserted.challengeId);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        return {
          ok: false,
          status: 402,
          body: errorBody(err.code ?? "challenge_binding_mismatch", err.message ?? String(e)),
          paid: false,
        };
      }
    }

    // 7) AGP-186 — el intento se persiste como 'pending' ANTES de firmar: si
    //    el envío muere a mitad (timeout/red/5xx), el retry reconoce el
    //    intento y NO re-firma. Aquí se libera el claim: el registro ya
    //    guarda solo.
    store.put({
      key: intentKey,
      status: "pending",
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      nonce,
      scopeKey,
    });
  } finally {
    store.releaseClaim(scopeKey);
  }

  // Firmar EIP-3009 sobre el reto EXACTO verificado. L-1 AEGIS: si la firma
  // falla, el registro 'pending' provisional es engañoso (nada se envió:
  // su outcome NO es desconocido) — se elimina antes de propagar el error
  // para que el retry posterior funcione de cero.
  let signature: string;
  try {
    signature = await wallet.signTypedData(
      { name: USDC_DOMAIN.name, version: USDC_DOMAIN.version, chainId: Number(requirementsRef.network.split(":")[1]) || X402_PAY_CHAIN_ID, verifyingContract: requirementsRef.asset },
      EIP3009_TYPES,
      authorization
    );
  } catch (e) {
    store.remove(intentKeyRef);
    throw e;
  }
  const header = Buffer.from(
    JSON.stringify({ x402Version: 2, scheme: "exact", network: requirementsRef.network, payload: { signature, authorization } })
  ).toString("base64");

  // AGP-196: se persiste el header firmado en el registro 'pending' del
  // intento: si el server responde estado no-terminal (settled "pending"),
  // el retry REENVÍA exactamente este X-Payment (mismo nonce/authorization,
  // reconciliación server-side) sin re-firmar.
  const pendingRecord = store.get(intentKeyRef);
  if (pendingRecord) {
    store.put({ ...pendingRecord, xPaymentHeader: header });
  }

  // 8) Reintento con X-Payment (alias PAYMENT-SIGNATURE, lección AGP-085).
  let second: Awaited<ReturnType<HttpFetchLike>>;
  try {
    second = await fetchWithTimeout(fetchImpl, url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Payment": header,
        "PAYMENT-SIGNATURE": header,
      },
      body: JSON.stringify(options.receipt),
    }, httpTimeoutMs);
  } catch (e) {
    if (isHttpTimeoutError(e)) {
      return { ok: false, status: 0, body: timeoutErrorBody(e.url, e.timeoutMs), paid: false };
    }
    throw e;
  }

  // La clasificación de la respuesta (anti-spoofing, 4xx/5xx, estado
  // no-terminal AGP-196 y confirmación) vive en settlePaymentResponse: es la
  // MISMA lógica para el envío original y para el resume del retry.
  return settlePaymentResponse(second, {
    intentKey: intentKeyRef,
    priorCreatedAt: priorRef?.createdAt,
    now,
    nonce,
    scopeKey,
    payer: wallet.address,
    store,
    ...(warning ? { warning } : {}),
  });}

/** AGP-196 — estado NO TERMINAL explícito del verifier en un body 2xx
 *  (H-187-A): payment.settled === "pending" o receiptInputVerdict.withheld.
 *  El server lo documenta como retryable con el MISMO X-Payment. */
function isNonTerminalPaymentBody(body: unknown): boolean {
  if (body === null || typeof body !== "object") return false;
  const b = body as {
    payment?: { settled?: unknown } | null;
    receiptInputVerdict?: { withheld?: unknown } | null;
  };
  if (b.payment !== null && typeof b.payment === "object" && b.payment.settled === "pending") {
    return true;
  }
  if (
    b.receiptInputVerdict !== null &&
    typeof b.receiptInputVerdict === "object" &&
    b.receiptInputVerdict.withheld === true
  ) {
    return true;
  }
  return false;
}

interface SettleResponseContext {
  intentKey: string;
  priorCreatedAt: number | undefined;
  now: number;
  nonce: string;
  scopeKey?: string;
  payer: string;
  store: PaymentStore;
  warning?: string;
}

/** Confirmación terminal: resultado cacheado para replay idempotente (24 h)
 *  y paid:true — la ÚNICA vía en que el buyer afirma cobrado. */
function confirmPaymentResponse(
  status: number,
  body: unknown,
  ctx: SettleResponseContext
): PayVerifyResult {
  const result: PayVerifyResult = {
    ok: true,
    status,
    body,
    paid: true,
    payer: ctx.payer,
    ...(ctx.warning ? { warning: ctx.warning } : {}),
  };
  ctx.store.put({
    key: ctx.intentKey,
    status: "confirmed",
    createdAt: ctx.priorCreatedAt ?? ctx.now,
    updatedAt: ctx.now,
    nonce: ctx.nonce,
    ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
    result: result as unknown as Record<string, unknown>,
  });
  return result;
}

/** Marca el intento 'pending' como reenviable (AGP-196): conserva el registro
 *  (con el header firmado persistido) y renueva updatedAt (la ventana TTL
 *  cuenta desde la última actividad de reconciliación). */
function markAwaitingSettlement(ctx: SettleResponseContext): void {
  const record = ctx.store.get(ctx.intentKey);
  if (record) {
    ctx.store.put({ ...record, awaitingSettlement: true, updatedAt: ctx.now });
  }
}

/** Clasifica la respuesta del envío con X-Payment (reintento AGP-162/186 o
 *  reenvío AGP-196 del MISMO header). Unifica las transiciones del store:
 *  402 anti-spoofing y 4xx → 'failed'; 5xx → se conserva 'pending' (outcome
 *  desconocido AGP-186); 2xx con estado no-terminal → 'pending' +
 *  awaitingSettlement (el retry reenvía el MISMO pago y reconcilia); 2xx con
 *  settled === true Y receipt presente, o body sin sección payment (legacy
 *  AGP-162), → 'confirmed'; 2xx con settled !== true → no pagado. */
async function settlePaymentResponse(
  res: Awaited<ReturnType<HttpFetchLike>>,
  ctx: SettleResponseContext
): Promise<PayVerifyResult> {
  const { store } = ctx;
  const failRecord = {
    key: ctx.intentKey,
    status: "failed" as const,
    createdAt: ctx.priorCreatedAt ?? ctx.now,
    updatedAt: ctx.now,
    nonce: ctx.nonce,
    ...(ctx.scopeKey ? { scopeKey: ctx.scopeKey } : {}),
  };
  // Anti-spoofing AGP-186 (intocable): volver a exigir pago tras enviarlo es
  // señal de MITM/rechazo. Rechazo definitivo: no se movió dinero → 'failed'
  // y un retry futuro puede pagar de cero (reto nuevo, firma nueva).
  if (res.status === 402) {
    store.put(failRecord);
    return {
      ok: false,
      status: 402,
      body: errorBody(
        "x402_spoofed",
        "el verifier volvió a exigir pago tras enviar el X-Payment: el reto cambió o el pago fue rechazado; NO se reintenta a ciegas"
      ),
      paid: false,
      ...(ctx.warning ? { warning: ctx.warning } : {}),
    };
  }
  if (!res.ok) {
    // 4xx = rechazo definitivo (no settlement): 'failed', reintentable. 5xx =
    // outcome desconocido (pudo settlear antes de caerse): se conserva
    // 'pending' y el retry no re-firmará (RETRYABLE_STATUSES /
    // UNKNOWN_X402_HINT de Coinbase, AGP-186 intacto).
    if (res.status < 500) {
      store.put(failRecord);
    }
    return {
      ok: false,
      status: res.status,
      body: errorBody(`http_${res.status}`, `receipt verifier respondió HTTP ${res.status} al reintento con pago`),
      paid: false,
      payer: ctx.payer,
      ...(ctx.warning ? { warning: ctx.warning } : {}),
    };
  }
  const body = await parseJson(res);
  const payment = (body as { payment?: unknown } | null)?.payment;
  // Body SIN sección payment (verifiers ajenos al estándar PHANTOM, fixtures
  // históricos): se conserva la semántica AGP-162/186 — cualquier 2xx con
  // body válido es confirmación y se cachea para replay idempotente.
  if (payment === undefined || payment === null || typeof payment !== "object") {
    return confirmPaymentResponse(res.status, body, ctx);
  }
  const settled = (payment as { settled?: unknown }).settled;
  if (isNonTerminalPaymentBody(body)) {
    // AGP-196 (H-187-A): NO TERMINAL (settled "pending" / verdict withheld):
    // el server dice "reintenta con el MISMO X-Payment mientras se confirma".
    // NO se cachea confirmed NI se reporta paid:true: el intento queda
    // 'pending' + awaitingSettlement y el retry reenvía exactamente el mismo
    // pago (nonce single-use: jamás un segundo cargo) reconciliando contra la
    // tx en vuelo. settled: "pending" comunica al caller que NO hay veredicto.
    markAwaitingSettlement(ctx);
    return {
      ok: false,
      status: res.status,
      body,
      paid: false,
      payer: ctx.payer,
      settled: "pending",
      ...(ctx.warning ? { warning: ctx.warning } : {}),
    };
  }
  const receiptPresent = (body as { receipt?: unknown }).receipt != null;
  if (settled === true && receiptPresent) {
    return confirmPaymentResponse(res.status, body, ctx);
  }
  if (settled === false) {
    // Rechazo terminal del settlement verificado por el server (sin
    // movimiento de fondos): 'failed' — el retry puede pagar de cero, igual
    // que un 4xx.
    store.put(failRecord);
    return {
      ok: false,
      status: res.status,
      body,
      paid: false,
      payer: ctx.payer,
      ...(ctx.warning ? { warning: ctx.warning } : {}),
    };
  }
  // settled === true sin receipt, o un valor inesperado ("local-validation",
  // formato desconocido): NO es un pago confirmado, pero tampoco un rechazo
  // tras el que sea seguro re-firmar. Conservador: se conserva 'pending' +
  // awaitingSettlement (reenvío del MISMO pago, nunca una firma nueva — un
  // cobro que sí ocurrió no puede duplicarse).
  markAwaitingSettlement(ctx);
  return {
    ok: false,
    status: res.status,
    body,
    paid: false,
    payer: ctx.payer,
    settled: "pending",
    ...(ctx.warning ? { warning: ctx.warning } : {}),
  };
}

/** AGP-196 — resume de un intento 'pending' que el server marcó como no
 *  terminal (awaitingSettlement): REENVÍA el MISMO X-Payment (header firmado
 *  persistido) con el mismo body del receipt. Jamás re-firma: la respuesta se
 *  clasifica con la MISMA lógica que el envío original (settlePaymentResponse). */
async function resumePendingPayment(options: {
  url: string;
  receipt: Record<string, unknown>;
  xPaymentHeader: string;
  fetchImpl: HttpFetchLike;
  httpTimeoutMs: number;
  store: PaymentStore;
  record: PaymentIntentRecord;
  payer: string;
  now?: number;
}): Promise<PayVerifyResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  let res: Awaited<ReturnType<HttpFetchLike>>;
  try {
    res = await fetchWithTimeout(options.fetchImpl, options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Payment": options.xPaymentHeader,
        "PAYMENT-SIGNATURE": options.xPaymentHeader,
      },
      body: JSON.stringify(options.receipt),
    }, options.httpTimeoutMs);
  } catch (e) {
    if (isHttpTimeoutError(e)) {
      // El reenvío se murió: el intento sigue 'pending' reenviable (otro
      // retry vuelve a reenviar el MISMO pago; no se perdió nada).
      return { ok: false, status: 0, body: timeoutErrorBody(e.url, e.timeoutMs), paid: false, settled: "pending" };
    }
    throw e;
  }
  return settlePaymentResponse(res, {
    intentKey: options.record.key,
    priorCreatedAt: options.record.createdAt,
    now,
    nonce: options.record.nonce ?? "",
    ...(options.record.scopeKey ? { scopeKey: options.record.scopeKey } : {}),
    payer: options.payer,
    store: options.store,
  });
}

async function parseJson(res: Awaited<ReturnType<HttpFetchLike>>): Promise<unknown> {
  const raw = await res.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { error: { code: `http_${res.status}`, message: `respuesta no JSON (HTTP ${res.status})`, snippet: raw.replace(/\s+/g, " ").trim().slice(0, 160) } };
  }
}
