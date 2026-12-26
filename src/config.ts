import { resolveHttpTimeoutMs } from "./http";

export const DEFAULT_API_URL = "https://pay.idphantom.com";
/** AGP-146: dominio propio del servicio receipt-verify (host del endpoint
 *  público GET /receipt/:receiptId/status, AGP-114). */
export const DEFAULT_RECEIPT_VERIFIER_URL = "https://api.idphantom.com";

export interface CliConfig {
  apiUrl: string;
  apiKey?: string;
  /** AGP-146: timeout por request HTTP en ms (env PHANTOM_HTTP_TIMEOUT_MS,
   *  default 15000). Nunca argv (AGP-057). */
  httpTimeoutMs?: number;
  /** AGP-146: base URL del receipt verifier para phantom_get_receipt
   *  (env PHANTOM_RECEIPT_VERIFIER_URL, default https://api.idphantom.com —
   *  dominio propio del servicio receipt-verify). */
  receiptVerifierUrl?: string;
  /** AGP-100: claves y configuración para las tools self-serve (register /
   *  authorize_budget). SOLO entran por variable de entorno (invariante
   *  AGP-057: nunca por argv — argv queda expuesto en shell history y ps). */
  payerPrivateKey?: string;
  funderPrivateKey?: string;
  /** AGP-123: clave de identidad portátil del agente para phantom_bind_identity.
   *  SOLO por entorno (AGP-057); la firma PoP EIP-712 se produce localmente. */
  identityPrivateKey?: string;
  routerAddress?: string;
  /** AGP-202: chain id del dominio PhantomPay para firmas de sesiones
   *  (env PHANTOM_CHAIN_ID, default 8453 = Base mainnet). */
  chainId?: number;
  /** AGP-202: token por defecto de las sesiones de pago
   *  (env PHANTOM_ASSET_CONTRACT, default USDC nativo en Base). */
  assetContract?: string;
  funnelSource?: "internal" | "external";
}

export function resolveCliConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): CliConfig {
  const args = parseFlags(argv);
  const apiUrl =
    readFlag(args, "api-url") ??
    readFlag(args, "apiUrl") ??
    env.PHANTOM_API_URL ??
    env.PHANTOM_API_BASE_URL ??
    DEFAULT_API_URL;
  const apiKey = readFlag(args, "api-key") ?? readFlag(args, "apiKey") ?? env.PHANTOM_API_KEY;
  const routerAddress = readFlag(args, "router-address") ?? env.PHANTOM_ROUTER_ADDRESS;
  const normalized = stripTrailingSlash(apiUrl);
  if (isInsecureRemoteUrl(normalized)) {
    throw new Error(
      `Refusing insecure API URL "${normalized}": use https:// (plain http is only allowed for localhost/127.0.0.1).`
    );
  }
  const funnelSource = env.PHANTOM_FUNNEL_SOURCE === "internal" ? "internal" : "external";
  const chainIdRaw = Number(env.PHANTOM_CHAIN_ID ?? 8453);
  const chainId = Number.isInteger(chainIdRaw) && chainIdRaw > 0 ? chainIdRaw : 8453;
  return {
    apiUrl: normalized,
    ...(apiKey ? { apiKey } : {}),
    httpTimeoutMs: resolveHttpTimeoutMs(env),
    receiptVerifierUrl: stripTrailingSlash(env.PHANTOM_RECEIPT_VERIFIER_URL ?? DEFAULT_RECEIPT_VERIFIER_URL),
    ...(env.PHANTOM_PAYER_PRIVATE_KEY ? { payerPrivateKey: env.PHANTOM_PAYER_PRIVATE_KEY } : {}),
    ...(env.PHANTOM_FUNDER_PRIVATE_KEY ? { funderPrivateKey: env.PHANTOM_FUNDER_PRIVATE_KEY } : {}),
    ...(env.PHANTOM_IDENTITY_PRIVATE_KEY ? { identityPrivateKey: env.PHANTOM_IDENTITY_PRIVATE_KEY } : {}),
    ...(routerAddress ? { routerAddress } : {}),
    chainId,
    ...(env.PHANTOM_ASSET_CONTRACT ? { assetContract: env.PHANTOM_ASSET_CONTRACT } : {}),
    funnelSource,
  };
}

function isInsecureRemoteUrl(value: string): boolean {
  if (!/^http:\/\//i.test(value)) return false;
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1" && hostname !== "[::1]";
  } catch {
    return true;
  }
}

function readFlag(args: Record<string, string | boolean>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function parseFlags(argv: string[]): Record<string, string | boolean> {
  const parsed: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) continue;
    const eq = raw.indexOf("=");
    if (eq !== -1) {
      parsed[raw.slice(2, eq)] = raw.slice(eq + 1);
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      parsed[key] = next;
      i++;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

export function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}
