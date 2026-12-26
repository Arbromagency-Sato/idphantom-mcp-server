/**
 * AGP-186 — Idempotencia persistente anti-doble-pago del buyer
 * (apps/mcp-server, tool phantom_verify_receipt_x402).
 *
 * Patrón Coinbase tropicalizado (bench/coinbase-cloudflare/INFORME.md §1.1/§4):
 *  - La clave del intento se computa y se PERSISTE ANTES de firmar el
 *    EIP-3009; un retry jamás genera una firma nueva para el mismo intento
 *    (agent-wallet.mjs:7693-7694: la idempotencyKey se retiene antes del pago).
 *  - "Outcome desconocido ⇒ NO re-firmar" (UNKNOWN_X402_HINT, :7695): si un
 *    intento quedó en estado 'pending' (timeout, error de red o 5xx — la
 *    autorización puede haberse enviado y hasta settleado), un retry devuelve
 *    `payment_outcome_unknown` y exige reconciliar contra el servicio antes
 *    de reintentar. Firmar de nuevo el mismo reto pagaría dos veces.
 *
 * Storage acotado, sin dependencias nuevas: JSON atómico (tmp + rename) en
 * disco, o Map en memoria cuando no hay ruta configurada. Límites: TTL
 * (default 24 h, la ventana de replay de Coinbase) y máximo de entradas
 * (default 500, expulsión por la más antigua). Un intento vencido puede
 * reintentarse de cero: el reto 402 del servidor también expira, así que el
 * flujo completo (nuevo challenge, nueva firma) es seguro tras el TTL.
 *
 * Fail-closed: si el archivo de disco está corrupto, el store LANZA (no
 * paga sin protección de idempotencia) — un store roto es peor que no pagar.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type PaymentIntentStatus =
  /** Autorización firmada y enviada, outcome NO definitivo (timeout / red /
   *  5xx). El pago pudo salir: NUNCA re-firmar sin reconciliar. */
  | "pending"
  /** Respuesta 2xx del verifier: resultado replayable tal cual. */
  | "confirmed"
  /** Rechazo definitivo (4xx, o 402 anti-spoofing): no se movió dinero;
   *  se permite un intento fresco (nueva firma sobre reto nuevo). */
  | "failed";

export interface PaymentIntentRecord {
  key: string;
  status: PaymentIntentStatus;
  /** Segundos unix. */
  createdAt: number;
  updatedAt: number;
  /** Nonce EIP-3009 usado en el intento (diagnóstico; NUNCA la firma). */
  nonce?: string;
  /** Resumen del resultado confirmado (para replay sin re-fetch). */
  result?: Record<string, unknown>;
  /** AGP-196: header X-Payment (base64) firmado para ESTE intento. Se
   *  persiste tras firmar para que, si el server responde estado NO TERMINAL
   *  (payment.settled === "pending", H-187-A), el retry REENVÍE exactamente
   *  el mismo pago (reconciliación que pide el server) sin re-firmar. OJO:
   *  es una autorización EIP-3009 USABLE (por el payee) hasta validBefore:
   *  el archivo del store pasa a tratarse como sensible. */
  xPaymentHeader?: string;
  /** AGP-196: true cuando el server respondió de forma EXPLÍCITA estado no
   *  terminal (settled "pending" / receiptInputVerdict.withheld, retryable).
   *  Distingue ese caso del 'pending' por timeout/red/5xx de AGP-186 (outcome
   *  genuinamente desconocido → payment_outcome_unknown, sin reenvío): solo
   *  con esta marca el retry reenvía el X-Payment persistido. */
  awaitingSettlement?: boolean;
  /** Clave de alcance (payer+recurso+receipt, sin requirements): índice
   *  para bloquear un retry ANTES del primer fetch — no queremos ni
   *  re-firmar ni re-enviar nada, incluida la lectura del reto. */
  scopeKey?: string;
}

export interface PaymentStore {
  get(key: string): PaymentIntentRecord | undefined;
  /** Resuelve el intento más reciente de un alcance (receipt+payer+recurso). */
  getByScope(scopeKey: string): PaymentIntentRecord | undefined;
  put(record: PaymentIntentRecord): void;
  /** Elimina un registro (p. ej. un provisional cuya firma falló — L-1 AEGIS). */
  remove(key: string): void;
  /** Claim SINCRÓNICO (jamás await) por alcance: true si se obtuvo. Es la
   *  exclusión mutua que cierra la carrera TOCTOU entre getByScope y el
   *  put(pending) — dos invocaciones concurrentes del mismo receipt en ESTE
   *  proceso: una entra, la otra se queda fuera (M-1 AEGIS). Por proceso:
   *  dos procesos NO se coordinan (ver nota de proceso único en
   *  FilePaymentStore). */
  tryClaim(scopeKey: string): boolean;
  /** Libera el claim de un alcance (idempotente). */
  releaseClaim(scopeKey: string): void;
}

export const PAYMENT_INTENT_TTL_SECONDS = 86_400; // 24 h — ventana replay Coinbase
export const PAYMENT_INTENT_MAX_ENTRIES = 500;

/** JSON canónico estable (claves ordenadas recursivamente) — la clave del
 *  intento debe ser idéntica para payloads semánticamente idénticos. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

export interface PaymentIntentKeyInput {
  payer: string;
  method: string;
  url: string;
  receipt: unknown;
  requirements: { network: string; asset: string; amount: string; payTo: string };
}

/** Clave determinista del intento lógico de pago (spike AGP-186: "storage
 *  del intento keyed por hash del payload"). Dos llamadas con el mismo
 *  pagador, recurso, reto y receipt son EL MISMO intento — cualquier
 *  diferencia (otro monto, payTo, red o receipt) es un intento distinto. */
export function computePaymentIntentKey(input: PaymentIntentKeyInput): string {
  return createHash("sha256")
    .update(
      canonicalize({
        v: 1,
        payer: input.payer.toLowerCase(),
        method: input.method,
        url: input.url,
        network: input.requirements.network,
        asset: input.requirements.asset.toLowerCase(),
        amount: input.requirements.amount,
        payTo: input.requirements.payTo.toLowerCase(),
        receiptHash: createHash("sha256").update(canonicalize(input.receipt)).digest("hex"),
      })
    )
    .digest("hex");
}

export interface PaymentScopeKeyInput {
  payer: string;
  method: string;
  url: string;
  receipt: unknown;
}

/** Clave de alcance: identifica "este pagador, este recurso, este receipt".
 *  No incluye los requirements del reto: para bloquear un retry con outcome
 *  desconocido no hace falta (ni es deseable) volver a preguntarle al
 *  servidor cuánto cobra — el intento previo manda igual. */
export function computePaymentScopeKey(input: PaymentScopeKeyInput): string {
  return createHash("sha256")
    .update(
      canonicalize({
        v: 1,
        payer: input.payer.toLowerCase(),
        method: input.method,
        url: input.url,
        receiptHash: createHash("sha256").update(canonicalize(input.receipt)).digest("hex"),
      })
    )
    .digest("hex");
}

interface StoreOptions {
  /** Segundos de vida de un intento (default 24 h). */
  ttlSeconds?: number;
  /** Máximo de entradas retenidas (default 500). */
  maxEntries?: number;
  /** Reloj inyectable para tests (segundos unix). */
  now?: () => number;
}

abstract class BasePaymentStore implements PaymentStore {
  protected readonly ttlSeconds: number;
  protected readonly maxEntries: number;
  protected readonly now: () => number;
  protected intents = new Map<string, PaymentIntentRecord>();
  /** Índice alcance → key del intento más reciente (1 por alcance). */
  protected scopes = new Map<string, string>();

  constructor(options: StoreOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? PAYMENT_INTENT_TTL_SECONDS;
    this.maxEntries = options.maxEntries ?? PAYMENT_INTENT_MAX_ENTRIES;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get(key: string): PaymentIntentRecord | undefined {
    this.prune();
    const record = this.intents.get(key);
    if (!record) return undefined;
    if (record.updatedAt + this.ttlSeconds <= this.now()) {
      this.intents.delete(key);
      this.persist();
      return undefined;
    }
    return record;
  }

  getByScope(scopeKey: string): PaymentIntentRecord | undefined {
    const key = this.scopes.get(scopeKey);
    if (!key) return undefined;
    const record = this.get(key);
    if (!record || record.scopeKey !== scopeKey) return undefined;
    return record;
  }

  put(record: PaymentIntentRecord): void {
    this.intents.set(record.key, record);
    if (record.scopeKey) this.scopes.set(record.scopeKey, record.key);
    this.prune();
    this.persist();
  }

  remove(key: string): void {
    if (!this.intents.delete(key)) return;
    for (const [scopeKey, k] of this.scopes) {
      if (k === key) this.scopes.delete(scopeKey);
    }
    this.persist();
  }

  /** Claims de exclusión mutua POR PROCESO (M-1 AEGIS): sincrónicos, sin
   *  awaits, así no hay ventana entre comprobar y reclamar. */
  private readonly claimedScopes = new Set<string>();

  tryClaim(scopeKey: string): boolean {
    if (this.claimedScopes.has(scopeKey)) return false;
    this.claimedScopes.add(scopeKey);
    return true;
  }

  releaseClaim(scopeKey: string): void {
    this.claimedScopes.delete(scopeKey);
  }

  /** Expulsa entradas fuera de TTL y por exceso de capacidad (las más
   *  antiguas por updatedAt), limpiando el índice de alcances huérfano. */
  protected prune(): void {
    const nowSec = this.now();
    for (const [key, record] of this.intents) {
      if (record.updatedAt + this.ttlSeconds <= nowSec) this.intents.delete(key);
    }
    if (this.intents.size > this.maxEntries) {
      const sorted = [...this.intents.values()].sort((a, b) => a.updatedAt - b.updatedAt);
      for (const record of sorted.slice(0, this.intents.size - this.maxEntries)) {
        this.intents.delete(record.key);
      }
    }
    for (const [scopeKey, key] of this.scopes) {
      if (!this.intents.has(key)) this.scopes.delete(scopeKey);
    }
  }

  protected abstract persist(): void;
}

/** Store en memoria (proceso). Cubre el escenario principal (timeout + retry
 *  del caller dentro de la sesión del MCP); no sobrevive a un reinicio. */
export class MemoryPaymentStore extends BasePaymentStore {
  protected persist(): void {
    /* noop — el Map ES el storage */
  }
}

/** Store persistente en JSON acotado. Escritura atómica (tmp + rename) para
 *  no dejar el archivo medio escrito si el proceso muere a mitad del pago —
 *  perder el store a mitad es exactamente el escenario que provoca el
 *  doble-pago que esta tarea elimina.
 *
 *  PROCESO ÚNICO (M-2 AEGIS): persist() reescribe el archivo entero sin
 *  merge ni lock entre procesos. PHANTOM_PAYMENT_STORE_PATH asume que UN
 *  SOLO proceso a la vez usa la ruta; en despliegues multi-proceso (varias
 *  réplicas, varios stdio drains) usa la memoria (sin la env var) o un store
 *  externo. Dentro de un proceso, el drain stdio es re-entrante (varias
 *  tools concurrentes en index.ts) y SÍ está cubierto: el claim de exclusión
 *  mutua (tryClaim) es por proceso y el archivo se escribe siempre desde el
 *  hilo único de Node. */
export class FilePaymentStore extends BasePaymentStore {
  constructor(
    private readonly filePath: string,
    options: StoreOptions = {}
  ) {
    super(options);
    this.load();
  }

  protected persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      JSON.stringify({
        version: 1,
        intents: Object.fromEntries(this.intents),
        scopes: Object.fromEntries(this.scopes),
      })
    );
    renameSync(tmp, this.filePath);
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return; // no existe todavía: store vacío
    }
    try {
      const parsed = JSON.parse(raw) as {
        version?: number;
        intents?: Record<string, PaymentIntentRecord>;
        scopes?: Record<string, string>;
      };
      if (parsed.version !== 1 || typeof parsed.intents !== "object" || parsed.intents === null) {
        throw new Error("formato inesperado");
      }
      for (const [key, record] of Object.entries(parsed.intents)) {
        if (
          typeof record.key === "string" &&
          typeof record.createdAt === "number" &&
          typeof record.updatedAt === "number" &&
          (record.status === "pending" || record.status === "confirmed" || record.status === "failed")
        ) {
          this.intents.set(key, record);
        }
      }
      if (typeof parsed.scopes === "object" && parsed.scopes !== null) {
        for (const [scopeKey, key] of Object.entries(parsed.scopes)) {
          if (this.intents.has(key)) this.scopes.set(scopeKey, key);
        }
      }
      this.prune();
    } catch (e) {
      // Fail-closed: un store corrupto significa que podríamos re-firmar un
      // pago cuyo outcome se desconoce. Mejor no pagar que pagar dos veces.
      throw new Error(
        `payment_store_corrupt: ${this.filePath} no se pudo leer (${e instanceof Error ? e.message : String(e)}); ` +
          "reconcilia los pagos pendientes manualmente y borra o repara el archivo antes de pagar de nuevo"
      );
    }
  }
}

/** Resolución del store desde entorno: PHANTOM_PAYMENT_STORE_PATH activa
 *  persistencia en disco (recomendado para despliegues: sobrevive reinicios
 *  del proceso MCP); sin la variable, store en memoria del proceso. */
export function createPaymentStoreFromEnv(env: NodeJS.ProcessEnv = process.env, options: StoreOptions = {}): PaymentStore {
  const filePath = env.PHANTOM_PAYMENT_STORE_PATH;
  if (filePath && filePath.length > 0) return new FilePaymentStore(filePath, options);
  return new MemoryPaymentStore(options);
}
