/**
 * AGP-186 — Spend controls del buyer delante de la firma (patrón
 * `x402Client.ts:166-198, 868-985` del SDK x402, bench §1.3/§4):
 * los requisitos del 402 que violan los controles se RECHAZAN ANTES de
 * firmar el EIP-3009, con error descriptivo y estable. Complementa, no
 * sustituye, el budget firmado on-chain.
 *
 *  - maxAmountPerPayment: cap por pago en unidades atómicas USDC
 *    (6 decimales). Default conservador $1 (1_000_000); `false` lo desactiva
 *    — override EXPLÍCITO del integrador, nunca por omisión.
 *  - allowedPayTo: allowlist de direcciones receptoras (any-by-default:
 *    sin lista no hay restricción; con lista, cualquier payTo fuera se
 *    rechaza — patrón "approved merchant list" de Cloudflare Virtual
 *    Wallets, bench §2).
 *  - allowedAssets: allowlist de activos por chainId. Default: USDC nativo
 *    en Base mainnet (8453) — la única red que este cliente paga hoy.
 *
 * Precedencia: defaults del paquete ← variables de entorno ← overrides
 * explícitos del integrador (los overrides ganan siempre).
 */

export interface SpendControlRequirements {
  network: string; // eip155:8453
  asset: string;
  amount: string; // unidades atómicas (6 decimales USDC)
  payTo: string;
}

/** USDC nativo en Base mainnet — el activo default permitido. */
export const USDC_BASE_MAINNET = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** Cap default por pago: $1.00 USDC en unidades atómicas. */
export const DEFAULT_MAX_AMOUNT_PER_PAYMENT_UNITS = 1_000_000n;

export type SpendControlErrorCode = "spend_limit_exceeded" | "payto_not_allowed" | "asset_not_allowed";

export class SpendControlError extends Error {
  readonly code: SpendControlErrorCode;

  constructor(code: SpendControlErrorCode, message: string) {
    super(message);
    this.name = "SpendControlError";
    this.code = code;
  }
}

export interface SpendControls {
  /** Cap por pago en unidades atómicas, o `false` para desactivarlo
   *  (override explícito del integrador — igual que el SDK x402). */
  maxAmountPerPayment: bigint | false;
  /** Allowlist de payTo (case-insensitive). `undefined` = permisivo. */
  allowedPayTo: string[] | undefined;
  /** Allowlist de activos por chainId (case-insensitive). */
  allowedAssets: Record<number, string[]>;
}

export function defaultSpendControls(): SpendControls {
  return {
    maxAmountPerPayment: DEFAULT_MAX_AMOUNT_PER_PAYMENT_UNITS,
    allowedPayTo: undefined,
    allowedAssets: { 8453: [USDC_BASE_MAINNET] },
  };
}

/** Valida los payment-requirements contra los controles. Lanza
 *  SpendControlError con código estable ANTES de cualquier firma. */
export function evaluateSpendControls(requirements: SpendControlRequirements, controls: SpendControls): void {
  const chainId = Number(requirements.network.split(":")[1]);
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new SpendControlError("asset_not_allowed", `network "${requirements.network}" no mapea a un chainId válido`);
  }
  const asset = requirements.asset.toLowerCase();
  const assets = controls.allowedAssets[chainId];
  if (!assets || !assets.map((a) => a.toLowerCase()).includes(asset)) {
    throw new SpendControlError(
      "asset_not_allowed",
      `activo ${requirements.asset} no permitido en ${requirements.network} (allowlist: ${(assets ?? []).join(", ") || "vacía"})`
    );
  }
  if (controls.allowedPayTo !== undefined) {
    const allowed = controls.allowedPayTo.map((a) => a.toLowerCase());
    if (!allowed.includes(requirements.payTo.toLowerCase())) {
      throw new SpendControlError(
        "payto_not_allowed",
        `payTo ${requirements.payTo} no está en la allowlist de merchants aprobados (${controls.allowedPayTo.join(", ")})`
      );
    }
  }
  if (controls.maxAmountPerPayment !== false) {
    const amount = BigInt(requirements.amount);
    if (amount > controls.maxAmountPerPayment) {
      throw new SpendControlError(
        "spend_limit_exceeded",
        `monto ${requirements.amount} unidades (>$1 USDC por defecto) excede el cap de ${controls.maxAmountPerPayment} ` +
          "unidades por pago; para pagarlo sube el cap explícitamente (override del integrador) — nunca por omisión"
      );
    }
  }
}

/** Overrides aceptados (todos opcionales): maxAmountPerPayment admite
 *  bigint/number/string parseable, o `false`/"false" para desactivar. */
export interface SpendControlsOverrides {
  maxAmountPerPayment?: bigint | number | string | false;
  allowedPayTo?: string[];
  allowedAssets?: Record<number, string[]>;
}

function parseMaxAmount(raw: string): bigint | false | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "false" || value === "off" || value === "none") return false;
  if (!/^\d+$/.test(value)) return undefined; // inválido: se ignora (fail-safe al default)
  return BigInt(value);
}

/** Resuelve los controles efectivos: defaults ← env ← overrides explícitos.
 *
 *  Env (nunca argv — invariante AGP-057):
 *  - PHANTOM_MAX_PAYMENT_UNITS: cap en unidades atómicas; "false" lo desactiva.
 *  - PHANTOM_ALLOWED_PAY_TO: direcciones separadas por coma (vacío = permisivo).
 *  - PHANTOM_ALLOWED_ASSETS: "chainId:0xaddr,chainId:0xaddr" (vacío = default).
 */
export function resolveSpendControls(
  env: NodeJS.ProcessEnv = process.env,
  overrides: SpendControlsOverrides = {}
): SpendControls {
  const controls = defaultSpendControls();

  const envMax = env.PHANTOM_MAX_PAYMENT_UNITS;
  if (envMax !== undefined && envMax.trim() !== "") {
    const parsed = parseMaxAmount(envMax);
    if (parsed !== undefined) controls.maxAmountPerPayment = parsed;
  }

  const envPayTo = env.PHANTOM_ALLOWED_PAY_TO;
  if (envPayTo !== undefined && envPayTo.trim() !== "") {
    controls.allowedPayTo = envPayTo
      .split(",")
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
  }

  const envAssets = env.PHANTOM_ALLOWED_ASSETS;
  if (envAssets !== undefined && envAssets.trim() !== "") {
    const assets: Record<number, string[]> = {};
    let valid = true;
    for (const pair of envAssets.split(",")) {
      const [chainRaw, addr] = pair.split(":").map((s) => s.trim());
      const chain = Number(chainRaw);
      if (!Number.isInteger(chain) || chain <= 0 || !/^0x[0-9a-fA-F]{40}$/.test(addr ?? "")) {
        valid = false;
        break;
      }
      (assets[chain] ??= []).push(addr);
    }
    if (valid) controls.allowedAssets = assets;
  }

  if (overrides.maxAmountPerPayment !== undefined) {
    const value = overrides.maxAmountPerPayment;
    if (value === false) {
      controls.maxAmountPerPayment = false;
    } else {
      const parsed = typeof value === "bigint" ? value : parseMaxAmount(String(value));
      if (parsed !== undefined && parsed !== false) controls.maxAmountPerPayment = parsed;
    }
  }
  if (overrides.allowedPayTo !== undefined) controls.allowedPayTo = overrides.allowedPayTo;
  if (overrides.allowedAssets !== undefined) controls.allowedAssets = overrides.allowedAssets;

  return controls;
}
