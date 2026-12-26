/**
 * AGP-146: timeouts fail-closed en TODOS los fetch del MCP (hallazgo del
 * benchmark Xenarch AGP-140: un fetch colgado dejaba la tool colgada para
 * siempre, sin error accionable). Dos piezas:
 *
 * 1) `fetchWithTimeout`: carrera entre el fetch real y un timer. Si vence el
 *    timer, se rechaza con `HttpTimeoutError` (fail-closed: el caller NUNCA
 *    interpreta silencio como éxito). El fetch real puede resolver después
 *    (fire-and-forget): su resultado se descarta.
 * 2) `timeoutErrorBody`: forma canónica del error para el envelope de las
 *    tools — { error: { code: "http_timeout", message, hint } }, misma forma
 *    que los errores http_<status> de parseResponse (AGP-144) para que el
 *    agente integrador lo pueda manejar igual.
 *
 * El timeout es configurable por entorno: PHANTOM_HTTP_TIMEOUT_MS (default
 * DEFAULT_HTTP_TIMEOUT_MS = 15s). Nunca argv (invariante AGP-057).
 */

export type HttpFetchLike = (url: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}>;

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export const HTTP_TIMEOUT_HINT =
  "The PHANTOM API did not respond in time. Retry later; if it persists, " +
  "check the service status or increase PHANTOM_HTTP_TIMEOUT_MS (env-only, never a CLI flag).";

/** Resuelve el timeout de HTTP desde el entorno. Valores inválidos caen al
 *  default (fail-safe, no fail-open). */
export function resolveHttpTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PHANTOM_HTTP_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_HTTP_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_HTTP_TIMEOUT_MS;
  return Math.floor(parsed);
}

export class HttpTimeoutError extends Error {
  readonly code = "http_timeout";
  readonly timeoutMs: number;
  readonly url: string;

  constructor(url: string, timeoutMs: number) {
    super(`http_timeout: request to ${redactUrl(url)} exceeded ${timeoutMs} ms`);
    this.name = "HttpTimeoutError";
    this.timeoutMs = timeoutMs;
    this.url = url;
  }
}

export function isHttpTimeoutError(e: unknown): e is HttpTimeoutError {
  return e instanceof HttpTimeoutError;
}

/** Cuerpo de error canónico para el envelope de las tools. */
export function timeoutErrorBody(url: string, timeoutMs: number) {
  return {
    error: {
      code: "http_timeout",
      message: `PHANTOM API request timed out after ${timeoutMs} ms (${redactUrl(url)})`,
      hint: HTTP_TIMEOUT_HINT,
    },
  };
}

/** fetch con timeout fail-closed. */
export async function fetchWithTimeout(
  fetchImpl: HttpFetchLike,
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number
): ReturnType<HttpFetchLike> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new HttpTimeoutError(url, timeoutMs)), timeoutMs);
      // No unref en browsers; en Node evita que el timer solo mantenga vivo
      // el proceso (los tests y el shutdown stdio lo agradecen).
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref(): void }).unref();
      }
    });
    return await Promise.race([fetchImpl(url, init), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Recorta el path de la URL en el mensaje: el host ayuda a diagnosticar,
 *  el query puede llevar datos sensibles (p. ej. ids de largo arbitrario). */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "<unparseable-url>";
  }
}
