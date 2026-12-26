/**
 * AGP-162 — Verificación fail-closed de la firma del reto 402 (cliente MCP).
 *
 * Contexto (GAP-05 de docs/proposals/agp157-stripe-mpp-deep.md): el reto
 * x402 se sirve en HTTP plano; sin firma, un MITM/proxy puede alterar
 * amount/payTo entre el 402 y el pago y el pagador firmaría un reto
 * distinto del que el servidor emitió. AGP-161 firma el reto con la wallet
 * de servicio; AGP-162 (este módulo) verifica esa firma ANTES de armar la
 * autorización EIP-3009. Toda falla lanza ChallengeVerifyError: el caller
 * NUNCA firma ni paga con un reto que no verificó (fail-closed).
 *
 * Contrato de firma (congelado, idéntico al del servidor AGP-161):
 *  - Esquema EIP-712.
 *  - Domain: { name: "PHANTOM-402", version: "1", chainId: 8453,
 *    verifyingContract: 0x0 }.
 *  - Tipo Phantom402Challenge: resource (string), payTo (address),
 *    amount (uint256), asset (address), expiresAt (uint256), salt (bytes32),
 *    network (string).
 */

import { ethers, type TypedDataField } from "ethers";

/** Domain EIP-712 congelado del reto PHANTOM-402. */
export const PHANTOM402_DOMAIN = {
  name: "PHANTOM-402",
  version: "1",
  chainId: 8453,
  verifyingContract: "0x0000000000000000000000000000000000000000",
} as const;

/** Types EIP-712 congelados del reto PHANTOM-402. */
export const PHANTOM402_TYPES = {
  Phantom402Challenge: [
    { name: "resource", type: "string" },
    { name: "payTo", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "asset", type: "address" },
    { name: "expiresAt", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "network", type: "string" },
  ],
} satisfies Record<string, TypedDataField[]>;

/**
 * AGP-188 — Reto PHANTOM-402 v2: challenge endurecido (nonce por reto,
 * validez temporal del pago y de los términos, binding pago↔reto).
 *
 * Mejora sobre los patrones detectados en el benchmark técnico:
 *  - x402 core (INFORME §4b/§6): la autorización EIP-3009 lleva
 *    validAfter/validBefore con buffers anti clock-drift (x402 exige
 *    validBefore > now+6s en verify; Primev exige now+60s) y el nonce de 32B
 *    lo consume el contrato on-chain. Nosotros llevamos esos controles al
 *    reto firmado: el SERVIDOR declara la ventana de pago que aceptará y el
 *    cliente falla closed si su pago no cabe en ella.
 *  - MPP (INFORME §1/§3, Challenge.ts:1030-1116 y evm/Types.ts:126): el
 *    challenge lleva nonce por emisión anti-replay y el nonce del pago
 *    EIP-3009 se deriva del challenge (keccak(challengeId, realm)), de modo
 *    que un pago ejecutado para un reto no sirve para otro.
 *
 * Compatibilidad (política documentada, ver docs/CHALLENGE-V2-COMPAT.md):
 *  - v1 (Phantom402Challenge, sin nonce) SIGUE ACEPTÁNDOSE dentro de la cota
 *    de TTL de 1h (AGP-185) con advertencia de deprecación. Un cliente 0.5.x
 *    antiguo ante un reto v2 falla closed (domain/types mismatch): el
 *    despliegue del servidor debe ser por etapas (firmar v1 hasta que los
 *    clientes actualicen) y anunciar la deprecación.
 *  - El tipo se renombra a Phantom402ChallengeV2 y el domain version pasa a
 *    "2": las dos señales distinguen el formato sin ambigüedad (un challenge
 *    mezclado domain-v1/types-v2 se rechaza, no se adivina).
 */
export const PHANTOM402_V2_DOMAIN = {
  name: "PHANTOM-402",
  version: "2",
  chainId: 8453,
  verifyingContract: "0x0000000000000000000000000000000000000000",
} as const;

/** Types EIP-712 congelados del reto PHANTOM-402 v2 (AGP-188). El ORDEN de
 *  los campos es parte del typehash: congelado, no reordenar. */
export const PHANTOM402_V2_TYPES = {
  Phantom402ChallengeV2: [
    { name: "resource", type: "string" },
    { name: "payTo", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "asset", type: "address" },
    { name: "salt", type: "bytes32" },
    { name: "network", type: "string" },
    /** Nonce aleatorio de 32B por challenge: identifica el reto (challengeId)
     *  y queda marcado como consumido cuando se usa (anti replay de larga
     *  duración, complementa el TTL de 1h: el TTL acota la ventana; el nonce
     *  impide reusar el mismo reto dentro de ella). */
    { name: "nonce", type: "bytes32" },
    /** Inicio de la ventana en la que el servidor acepta la autorización de
     *  pago (pago "aún no válido" antes de este instante). */
    { name: "validAfter", type: "uint256" },
    /** Fin de esa ventana: la autorización EIP-3009 debe caducar antes. */
    { name: "validBefore", type: "uint256" },
    /** Expiración de los términos del reto (cuándo deja de ser una oferta
     *  aceptable, sea cual sea la ventana de pago). */
    { name: "validUntil", type: "uint256" },
  ],
} satisfies Record<string, TypedDataField[]>;

/**
 * Buffer anti clock-drift para la validez temporal (segundos).
 * Referencias del benchmark: x402 exige validBefore > now+6s en verify
 * (exact/facilitator/eip3009.ts:279); Primev exige now+60s (api/verify.ts:16).
 * Adoptamos 60s: el cliente debe tener margen real para firmar y enviar el
 * pago aunque su reloj vaya 1 min por detrás del del servidor.
 */
export const PHANTOM402_DRIFT_BUFFER_SECONDS = 60;

/** Cota de TTL (H-2 red team AGP-178, verificación AGP-185): un reto con
 *  vigencia excesiva amplía la ventana de replay del compromiso firmado. El
 *  servidor firma con TTL corto; aceptar >1h solo puede ser mala
 *  configuración o un reto re-firmado. Aplica a expiresAt (v1) y validUntil
 *  (v2). Fail-closed: se rechaza, nunca se firma/paga. */
export const MAX_CHALLENGE_TTL_SECONDS = 3600;

/**
 * Realm del binding pago↔reto (patrón MPP, evm/Types.ts:126): el nonce de la
 * autorización EIP-3009 del pago = keccak256(challengeId, realm). Se fija al
 * domain name EIP-712 "PHANTOM-402" (well-known, hardcodeado, igual que
 * EXPECTED_402_SERVICE_SIGNER): un atacante con control del entorno no puede
 * redirigir el realm a otro servicio. Un pago ejecutado para un reto NO sirve
 * para otro aunque amount/payTo coincidan.
 */
export const PHANTOM402_PAYMENT_REALM = "PHANTOM-402";

/** Política de compatibilidad v1 (AGP-188): aceptar solo dentro de la cota de
 *  TTL existente y anunciar deprecación. */
export const PHANTOM402_V1_DEPRECATION_WARNING =
  "reto 402 v1 (sin nonce): aceptado por compatibilidad AGP-188 dentro de la cota de TTL de 1h. " +
  "El formato v1 está DEPRECADO: el servidor debe migrar a Phantom402ChallengeV2 " +
  "(nonce + validAfter/validBefore/validUntil + binding pago↔reto); una versión futura del " +
  "cliente lo rechazará fail-closed.";

/**
 * Wallet que firma el reto 402 (AGP-161): es la RECEIPT_SIGNER_KEY del
 * servicio (la misma clave que firma los receipts EIP-712 desde AGP-089), no
 * la wallet canary de pagos. Dirección PÚBLICA — no es un secreto; se
 * hardcodea para que el cliente no dependa de configuración que un atacante
 * con control del entorno podría apuntar a otra clave. Verificada en vivo
 * contra producción el 2026-11-23 (challenge de api.idphantom.com/verify).
 * Case-insensitive en las comparaciones.
 */
export const EXPECTED_402_SERVICE_SIGNER =
  "0x9a94EBa79B096F0C3ccD7d859E934774612E7565";

export type ChallengeVerifyCode =
  | "challenge_missing"
  | "challenge_malformed"
  | "challenge_domain_mismatch"
  | "challenge_types_mismatch"
  | "challenge_signature_invalid"
  | "challenge_signer_mismatch"
  | "challenge_expired"
  | "challenge_not_yet_valid"
  | "challenge_ttl_too_long"
  | "challenge_nonce_reused"
  | "challenge_binding_mismatch"
  | "challenge_resource_mismatch"
  | "challenge_payment_mismatch";

/** Error de verificación del reto. Todo fallo de verificación es fatal para
 *  el pago: el caller debe propagarlo y NUNCA firmar el EIP-3009. */
export class ChallengeVerifyError extends Error {
  readonly code: ChallengeVerifyCode;

  constructor(code: ChallengeVerifyCode, message: string) {
    super(message);
    this.name = "ChallengeVerifyError";
    this.code = code;
  }
}

export interface Phantom402Message {
  resource: string;
  payTo: string;
  amount: string;
  asset: string;
  expiresAt: string | number;
  salt: string;
  network: string;
}

/** Challenge EIP-712 tal como viaja en el JSON del 402 (AGP-161). */
export interface Phantom402Challenge {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  message: Phantom402Message;
  /** Firma EIP-712 (0x-hex, 65 bytes). */
  signature: string;
  /** Signer declarado por el servidor (debe coincidir con recoverAddress). */
  signer: string;
}

/** Mensaje del challenge v2 (AGP-188). */
export interface Phantom402MessageV2 {
  resource: string;
  payTo: string;
  amount: string;
  asset: string;
  salt: string;
  network: string;
  nonce: string;
  validAfter: string | number;
  validBefore: string | number;
  validUntil: string | number;
}

/** Challenge EIP-712 v2 tal como viaja en el JSON del 402 (AGP-188). */
export interface Phantom402ChallengeV2 {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  message: Phantom402MessageV2;
  signature: string;
  signer: string;
}

export type AnyPhantom402Challenge = Phantom402Challenge | Phantom402ChallengeV2;

/** Resultado de una verificación exitosa. Para v2 incluye el challengeId
 *  (nonce del reto) y la ventana de pago declarada por el servidor — el
 *  caller usa ambos para construir la autorización EIP-3009 ligada al reto.
 *  Para v1 (legacy) incluye la advertencia de deprecación documentada. */
export interface VerifiedChallenge {
  recovered: string;
  version: 1 | 2;
  /** v2: nonce del challenge = identidad criptográfica del reto. */
  challengeId?: string;
  /** v2: ventana [validAfter, validBefore] que el servidor exige para la
   *  autorización de pago (strings uint). */
  paymentWindow?: { validAfter: string; validBefore: string };
  /** v1: advertencia de deprecación (compatibilidad AGP-188). */
  warning?: string;
}

/**
 * Cache de nonces consumidos (anti replay de larga duración, AGP-188).
 * Por proceso: un MCP server de larga vida paga muchas veces; si el mismo
 * nonce de reto aparece dos veces, el segundo se rechaza fail-closed con
 * "challenge_nonce_reused" (el servidor debería emitir un reto nuevo por
 * 402; un nonce repetido es señal de replay o de servidor mal configurado).
 * El servidor (apps/api) mantiene SU propio registro de nonces consumidos al
 * aceptar el pago; esta cache es la línea defensiva del cliente.
 */
export interface Phantom402NonceCache {
  /** true si el nonce ya fue marcado y aún no expira. */
  isSeen(nonce: string, now: number): boolean;
  /** Marca el nonce como consumido; expira en now + ttlSeconds. */
  mark(nonce: string, now: number): void;
}

export interface NonceCacheOptions {
  /** Segundos de vigencia de cada marca (default: cota de TTL, 1h). */
  ttlSeconds?: number;
  /** Tope de entradas vivas (evicción FIFO del más antiguo; default 10 000). */
  maxEntries?: number;
}

/** Cache de nonces en memoria (default del proceso, inyectable en tests). */
export function createPhantom402NonceCache(opts: NonceCacheOptions = {}): Phantom402NonceCache {
  const ttlSeconds = opts.ttlSeconds ?? MAX_CHALLENGE_TTL_SECONDS;
  const maxEntries = opts.maxEntries ?? 10_000;
  const seen = new Map<string, number>(); // nonce (lowercase) → expiraEn (seg unix)
  const sweep = (now: number): void => {
    for (const [nonce, expiresAt] of seen) {
      if (expiresAt <= now) seen.delete(nonce);
    }
  };
  return {
    isSeen(nonce, now) {
      sweep(now);
      return seen.has(nonce.toLowerCase());
    },
    mark(nonce, now) {
      sweep(now);
      const key = nonce.toLowerCase();
      if (seen.has(key)) return;
      if (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value as string | undefined;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.set(key, now + ttlSeconds);
    },
  };
}

let defaultNonceCache: Phantom402NonceCache = createPhantom402NonceCache();

/** Reinicia el cache por defecto (tests que necesitan aislar nonces). */
export function resetPhantom402NonceCacheForTests(): void {
  defaultNonceCache = createPhantom402NonceCache();
}

/**
 * Deriva el nonce de la autorización EIP-3009 del pago a partir del
 * challengeId, atando el pago al reto (patrón MPP, evm/Types.ts:126:
 * keccak256([challengeId, realm])). Determinista: el MISMO reto siempre
 * produce el MISMO nonce de pago, así que un pago hecho para otro reto no
 * encaja aunque amount/payTo coincidan.
 */
export function derivePaymentNonce(
  challengeId: string,
  realm: string = PHANTOM402_PAYMENT_REALM
): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(challengeId)) {
    throw new ChallengeVerifyError(
      "challenge_malformed",
      `challengeId ${challengeId} no es bytes32 (0x + 64 hex)`
    );
  }
  return ethers.solidityPackedKeccak256(["bytes32", "string"], [challengeId, realm]);
}

/**
 * Verificación fail-closed del binding pago↔reto: la autorización EIP-3009
 * debe llevar exactamente el nonce derivado del challengeId. La usa el
 * cliente tras construir la autorización (defensa en profundidad) y puede
 * usarla el servidor al verificar el X-Payment (misma referencia de código,
 * misma regla). Cualquier nonce distinto → challenge_binding_mismatch.
 */
export function assertPaymentBinding(
  authorization: { nonce: string },
  challengeId: string,
  realm: string = PHANTOM402_PAYMENT_REALM
): void {
  const expected = derivePaymentNonce(challengeId, realm);
  if (authorization.nonce.toLowerCase() !== expected.toLowerCase()) {
    throw new ChallengeVerifyError(
      "challenge_binding_mismatch",
      `nonce del pago ${authorization.nonce} != keccak(challengeId, realm) ${expected} — ` +
        "el pago no está ligado a este reto (cada reto exige su propio pago)"
    );
  }
}

/** Lo que se va a pagar: el path pagado + los payment-requirements del 402
 *  contra los que se valida el mensaje firmado. */
/** recoverAddress del digest EIP-712; cualquier excepción de verificación se
 *  normaliza a challenge_signature_invalid (fail-closed: una firma que no se
 *  puede verificar jamás habilita el pago). */
function recoverChallengeSigner(
  domain: Record<string, unknown>,
  types: Record<string, Array<{ name: string; type: string }>>,
  message: Phantom402Message,
  signature: string,
  fail: (code: ChallengeVerifyCode, reason: string) => never
): string {
  try {
    return ethers
      .verifyTypedData(domain as never, types as never, message as never, signature)
      .toLowerCase();
  } catch (e) {
    fail("challenge_signature_invalid", `reto 402: firma no verificable: ${(e as Error).message}`);
  }
}

export interface ChallengeRequirements {
  /** Path pagado, tal como lo firma el servidor (p. ej. "POST /verify"). */
  resource: string;
  payTo: string;
  amount: string;
  asset: string;
}

export interface VerifyChallengeOptions {
  /** Signer esperado (default EXPECTED_402_SERVICE_SIGNER). Inyectable en
   *  tests para firmar con una clave de prueba. */
  expectedSigner?: string;
  /** Segundos unix "ahora" (inyectable en tests). Default: Date.now()/1000. */
  now?: number;
  /** Cache de nonces consumidos (anti replay AGP-188). Default: cache por
   *  proceso; inyectable en tests para aislar casos. */
  nonceCache?: Phantom402NonceCache;
}

/**
 * Resuelve el modo estricto desde el entorno (env PHANTOM_402_STRICT).
 * Default "true" (fail-closed). Solo el literal "false" relaja; cualquier
 * otro valor (vacío ya cubierto, basura, "0", "no") queda en estricto
 * (fail-safe: un valor de config inválido nunca abre el grifo del pago).
 */
export function resolve402Strict(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PHANTOM_402_STRICT;
  if (raw === undefined || raw === "") return true;
  return raw.trim().toLowerCase() !== "false";
}

/** Comparación SEMÁNTICA del domain (campo por campo): un JSON.stringify
 *  directo es frágil ante el orden de claves del serializador del servidor. */
function domainMatchesContract(
  domain: Record<string, unknown>,
  contract: { name: string; version: string; chainId: number; verifyingContract: string }
): boolean {
  return (
    domain.name === contract.name &&
    domain.version === contract.version &&
    Number(domain.chainId) === contract.chainId &&
    String(domain.verifyingContract).toLowerCase() ===
      contract.verifyingContract.toLowerCase()
  );
}

/** Comparación semántica de types: mismo tipo con los mismos campos en
 *  el mismo orden (el orden de campos es parte del typehash EIP-712). */
function typesMatchContract(
  types: Record<string, Array<{ name: string; type: string }>>,
  expected: Record<string, TypedDataField[]>
): boolean {
  const [typeName, fields] = Object.entries(expected)[0];
  const actual = types?.[typeName];
  if (!Array.isArray(actual) || actual.length !== fields.length) return false;
  return actual.every(
    (f, i) => f && f.name === fields[i].name && f.type === fields[i].type
  );
}

/** Detecta la versión del challenge por sus types congelados. Types que no
 *  coinciden con ningún contrato → 0. Un challenge MEZCLADO (types v2 con
 *  domain v1 o viceversa) se detecta en la comprobación de domain: se
 *  rechaza con domain_mismatch, no se adivina la versión. */
function detectChallengeVersion(
  types: Record<string, Array<{ name: string; type: string }>>
): 0 | 1 | 2 {
  if (typesMatchContract(types, PHANTOM402_TYPES)) return 1;
  if (typesMatchContract(types, PHANTOM402_V2_TYPES)) return 2;
  return 0;
}

/** Chequeos de formato comunes a v1 y v2 sobre los campos base del mensaje. */
function checkBaseMessageFields(
  message: {
    resource?: unknown;
    payTo?: unknown;
    amount?: unknown;
    asset?: unknown;
    salt?: unknown;
    network?: unknown;
  },
  fail: (code: ChallengeVerifyCode, message: string) => never
): void {
  if (typeof message.resource !== "string" || message.resource.length === 0) {
    fail("challenge_malformed", "reto 402: message.resource ausente");
  }
  if (!ethers.isAddress(String(message.payTo))) {
    fail("challenge_malformed", `reto 402: message.payTo ${message.payTo} no es una address válida`);
  }
  if (!ethers.isAddress(String(message.asset))) {
    fail("challenge_malformed", `reto 402: message.asset ${message.asset} no es una address válida`);
  }
  if (!/^\d+$/.test(String(message.amount))) {
    fail("challenge_malformed", `reto 402: message.amount ${message.amount} no es uint`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(message.salt))) {
    fail("challenge_malformed", "reto 402: message.salt debe ser 0x + 64 hex (bytes32)");
  }
  if (typeof message.network !== "string" || message.network.length === 0) {
    fail("challenge_malformed", "reto 402: message.network ausente");
  }
}

/** Coherencia del mensaje firmado con lo que se va a pagar (común v1/v2). */
function checkRequirementsMatch(
  message: { resource: string; payTo: string; amount: string; asset: string },
  requirements: ChallengeRequirements,
  fail: (code: ChallengeVerifyCode, message: string) => never
): void {
  if (message.resource !== requirements.resource) {
    fail(
      "challenge_resource_mismatch",
      `reto 402: resource "${message.resource}" != path pagado "${requirements.resource}"`
    );
  }
  if (message.payTo.toLowerCase() !== requirements.payTo.toLowerCase()) {
    fail(
      "challenge_payment_mismatch",
      `reto 402: payTo ${message.payTo} != payment-requirements ${requirements.payTo}`
    );
  }
  if (String(message.amount) !== String(requirements.amount)) {
    fail(
      "challenge_payment_mismatch",
      `reto 402: amount ${message.amount} != payment-requirements ${requirements.amount}`
    );
  }
  if (message.asset.toLowerCase() !== requirements.asset.toLowerCase()) {
    fail(
      "challenge_payment_mismatch",
      `reto 402: asset ${message.asset} != payment-requirements ${requirements.asset}`
    );
  }
}

/**
 * Verifica el challenge del 402 (v1 o v2) contra el contrato congelado y los
 * payment-requirements. Lanza ChallengeVerifyError en cualquier falla.
 * Éxito: devuelve VerifiedChallenge (versión; para v2 el challengeId y la
 * ventana de pago declarada por el servidor; para v1 la advertencia de
 * deprecación documentada en la política AGP-188).
 *
 * AGP-188 (v2): nonce de 32B por reto (marcado en el cache anti replay al
 * verificarse), validez temporal validAfter/validBefore/validUntil con buffer
 * anti clock-drift de PHANTOM402_DRIFT_BUFFER_SECONDS, y el challengeId queda
 * disponible para el binding pago↔reto (derivePaymentNonce).
 */
export function verifyPhantom402Challenge(
  challenge: AnyPhantom402Challenge,
  requirements: ChallengeRequirements,
  opts: VerifyChallengeOptions = {}
): VerifiedChallenge {
  const expectedSigner = (opts.expectedSigner ?? EXPECTED_402_SERVICE_SIGNER).toLowerCase();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const fail = (code: ChallengeVerifyCode, message: string): never => {
    throw new ChallengeVerifyError(code, message);
  };

  // 1) Estructura del challenge.
  if (!challenge || typeof challenge !== "object") {
    fail("challenge_malformed", "reto 402: challenge ausente o no es un objeto");
  }
  const { domain, types, message, signature, signer } = challenge;
  if (!domain || !types || !message || typeof signature !== "string" || typeof signer !== "string") {
    fail("challenge_malformed", "reto 402: challenge incompleto (domain/types/message/signature/signer)");
  }
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    fail("challenge_malformed", "reto 402: signature debe ser 0x + 130 hex (65 bytes)");
  }
  if (!ethers.isAddress(signer)) {
    fail("challenge_malformed", `reto 402: signer ${signer} no es una address válida`);
  }

  // 2) Versión por types congelados + domain EXACTO de esa versión: un
  //    atacante que altere el chainId o el verifyingContract cambia el digest
  //    y la recover falla, pero verificarlo explícito da un diagnóstico claro
  //    en vez de un genérico "firma inválida". Un challenge mezclado (types
  //    v2 + domain v1) se rechaza aquí: no se adivina.
  const version = detectChallengeVersion(types);
  if (version === 0) {
    fail(
      "challenge_types_mismatch",
      "reto 402: types != Phantom402Challenge ni Phantom402ChallengeV2 congelados"
    );
  }
  const domainContract = version === 1 ? PHANTOM402_DOMAIN : PHANTOM402_V2_DOMAIN;
  if (!domainMatchesContract(domain as Record<string, unknown>, domainContract)) {
    fail(
      "challenge_domain_mismatch",
      `reto 402: domain != contrato PHANTOM-402 v${version} congelado (${JSON.stringify(domain)})`
    );
  }

  // 3) Campos del mensaje. Los de FORMATO van antes del recover (diagnóstico
  //    "malformed" por delante de "signature_invalid", regresión AGP-178).
  checkBaseMessageFields(message as unknown as Record<string, unknown>, fail);
  if (version === 1) {
    if (!/^\d+$/.test(String((message as Phantom402Message).expiresAt))) {
      fail("challenge_malformed", `reto 402: message.expiresAt ${(message as Phantom402Message).expiresAt} no es uint`);
    }
  } else {
    const m = message as Phantom402MessageV2;
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(m.nonce))) {
      fail("challenge_malformed", "reto 402 v2: message.nonce debe ser 0x + 64 hex (bytes32)");
    }
    for (const field of ["validAfter", "validBefore", "validUntil"] as const) {
      if (!/^\d+$/.test(String(m[field]))) {
        fail("challenge_malformed", `reto 402 v2: message.${field} ${m[field]} no es uint`);
      }
    }
  }

  // 4) recoverAddress == signer declarado == signer esperado.
  const recovered = recoverChallengeSigner(domain, types, message as never, signature, fail);
  if (recovered !== signer.toLowerCase()) {
    fail(
      "challenge_signature_invalid",
      `reto 402: firma inválida (recoverAddress ${recovered} != signer declarado ${signer}) — el reto fue alterado o re-firmado`
    );
  }
  if (recovered !== expectedSigner) {
    fail(
      "challenge_signer_mismatch",
      `reto 402: firmante ${recovered} no es el servicio esperado (${expectedSigner}) — posible MITM`
    );
  }

  if (version === 1) {
    // 5-v1) Vigencia (expiresAt) y cota de TTL — sin cambios respecto a
    //       AGP-162/185 (el formato ya se validó en el paso 3). Política
    //       AGP-188: se acepta con advertencia de deprecación (ver
    //       PHANTOM402_V1_DEPRECATION_WARNING).
    const expiresAt = BigInt(String((message as Phantom402Message).expiresAt));
    if (expiresAt <= BigInt(now)) {
      fail(
        "challenge_expired",
        `reto 402: expirado (expiresAt ${expiresAt} <= ahora ${now}) — pedí un reto nuevo`
      );
    }
    if (expiresAt > BigInt(now) + BigInt(MAX_CHALLENGE_TTL_SECONDS)) {
      fail(
        "challenge_ttl_too_long",
        `reto 402: TTL excesivo (expiresAt ${expiresAt} > ahora ${now} + 1h) — ` +
          "un reto con tanta vigencia amplía la ventana de replay; pedí un reto nuevo"
      );
    }
    checkRequirementsMatch(message as Phantom402Message, requirements, fail);
    return { recovered, version: 1, warning: PHANTOM402_V1_DEPRECATION_WARNING };
  }

  // 5-v2) Vigencia temporal del challenge endurecido (AGP-188). El formato
  //       de los campos ya se validó en el paso 3.
  const m = message as Phantom402MessageV2;
  const nonce = String(m.nonce).toLowerCase();
  const validAfter = BigInt(String(m.validAfter));
  const validBefore = BigInt(String(m.validBefore));
  const validUntil = BigInt(String(m.validUntil));
  const drift = BigInt(PHANTOM402_DRIFT_BUFFER_SECONDS);

  // 5a) Anti replay de larga duración (complementa el TTL: el TTL acota la
  //     ventana; el nonce impide reusar el mismo reto dentro de ella). El
  //     nonce se marca como consumido SOLO si el resto de la verificación
  //     termina en éxito (abajo), para no envenenar la cache con retos
  //     inválidos.
  const nonceCache = opts.nonceCache ?? defaultNonceCache;
  if (nonceCache.isSeen(nonce, now)) {
    fail(
      "challenge_nonce_reused",
      `reto 402 v2: nonce ${nonce} ya fue usado por este cliente — posible replay; pedí un reto nuevo`
    );
  }

  // 5b) Validez temporal. Orden de los chequeos elegido por diagnóstico:
  //     primero si los términos ya caducaron, luego la coherencia estructural
  //     de las ventanas, y al final si la ventana de pago da margen ahora.
  if (validUntil <= BigInt(now)) {
    fail(
      "challenge_expired",
      `reto 402 v2: términos expirados (validUntil ${validUntil} <= ahora ${now}) — pedí un reto nuevo`
    );
  }
  if (validUntil > BigInt(now) + BigInt(MAX_CHALLENGE_TTL_SECONDS)) {
    fail(
      "challenge_ttl_too_long",
      `reto 402 v2: TTL excesivo (validUntil ${validUntil} > ahora ${now} + 1h) — ` +
        "un reto con tanta vigencia amplía la ventana de replay; pedí un reto nuevo"
    );
  }
  if (validAfter >= validBefore) {
    fail(
      "challenge_malformed",
      `reto 402 v2: ventana de pago vacía (validAfter ${validAfter} >= validBefore ${validBefore})`
    );
  }
  if (validUntil < validBefore) {
    fail(
      "challenge_malformed",
      `reto 402 v2: los términos expiran antes de cerrar la ventana de pago (validUntil ${validUntil} < validBefore ${validBefore})`
    );
  }
  if (validBefore <= BigInt(now) + drift) {
    fail(
      "challenge_expired",
      `reto 402 v2: ventana de pago cerrada (validBefore ${validBefore} <= ahora ${now} + ${PHANTOM402_DRIFT_BUFFER_SECONDS}s de margen) — ` +
        "no da tiempo a firmar y enviar el pago; pedí un reto nuevo"
    );
  }
  if (validAfter > BigInt(now) + drift) {
    fail(
      "challenge_not_yet_valid",
      `reto 402 v2: aún no válido (validAfter ${validAfter} > ahora ${now} + ${PHANTOM402_DRIFT_BUFFER_SECONDS}s de margen) — ` +
        "el reto exige esperar o hay desfase de reloj; pide un reto nuevo"
    );
  }

  checkRequirementsMatch(m, requirements, fail);

  // 6) Éxito v2: el reto queda consumido para este proceso.
  nonceCache.mark(nonce, now);
  return {
    recovered,
    version: 2,
    challengeId: nonce,
    paymentWindow: { validAfter: validAfter.toString(), validBefore: validBefore.toString() },
  };
}

export type AssertChallengeResult =
  | {
      ok: true;
      recovered: string;
      version: 1 | 2;
      challengeId?: string;
      paymentWindow?: { validAfter: string; validBefore: string };
      warning?: string;
    }
  | { ok: false; skipped: true; warning: string };

/**
 * Punto de entrada del flujo de pago: exige el challenge y lo verifica.
 *  - challenge ausente + strict  → ChallengeVerifyError "servidor sin firma:
 *    rehusado" (fail-closed, NUNCA pagar a ciegas).
 *  - challenge ausente + !strict → { skipped, warning } (transición AGP-161:
 *    servidor viejo sin firma; el caller loguea y continúa).
 *  - challenge v1 presente       → verificación completa + warning de
 *    deprecación (política AGP-188: aceptar dentro del TTL y anunciar).
 *  - challenge v2 presente       → verificación completa endurecida (nonce
 *    anti replay, ventana temporal, challengeId para el binding del pago).
 */
export function assertPhantom402Challenge(
  challenge: AnyPhantom402Challenge | undefined | null,
  requirements: ChallengeRequirements,
  opts: VerifyChallengeOptions & { strict?: boolean } = {}
): AssertChallengeResult {
  if (challenge === undefined || challenge === null) {
    if (opts.strict ?? resolve402Strict()) {
      throw new ChallengeVerifyError(
        "challenge_missing",
        "servidor sin firma: rehusado (el 402 no incluye challenge EIP-712; " +
          "el servidor no es el desplegado con AGP-161 o hay un MITM en el medio). " +
          "Set PHANTOM_402_STRICT=false SOLO como transición controlada."
      );
    }
    return {
      ok: false,
      skipped: true,
      warning:
        "servidor sin firma: PHANTOM_402_STRICT=false, se omite la verificación " +
        "del reto 402 y se paga el challenge sin autenticar (transición AGP-161). " +
        "Vulnerable a MITM/tampering hasta que el servidor despliegue firma.",
    };
  }
  const verified = verifyPhantom402Challenge(challenge, requirements, opts);
  return { ok: true, ...verified };
}
