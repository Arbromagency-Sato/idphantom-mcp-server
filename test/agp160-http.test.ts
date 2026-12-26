/**
 * AGP-160 — Tests directos de apps/mcp-server/src/http.ts (AGP-146).
 *
 * Frente débil detectado en la auditoría: el helper de timeout fail-closed que
 * protege TODOS los fetch del MCP no tenía test unitario directo (agp146-*
 * lo ejercita solo de pasada vía register). Con timers cortos inyectados y
 * reloj real, se valida: la carrera fetch-vs-timer, el fail-closed, la
 * redacción de URLs (anti-filtración de query strings) y la resolución
 * fail-safe del timeout por entorno.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchWithTimeout,
  HTTP_TIMEOUT_HINT,
  HttpTimeoutError,
  isHttpTimeoutError,
  resolveHttpTimeoutMs,
  timeoutErrorBody,
  type HttpFetchLike,
} from "../src/http";

function fakeResponse(body = "{}") {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => body,
  };
}

describe("http.ts (AGP-160, directo)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe("fetchWithTimeout", () => {
    it("el fetch que resuelve antes del timer gana la carrera", async () => {
      const fetchImpl: HttpFetchLike = async () => fakeResponse('{"ok":true}');
      const res = await fetchWithTimeout(fetchImpl, "https://api.example.com/x", undefined, 1000);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"ok":true}');
    });

    it("fetch colgado → HttpTimeoutError fail-closed (nunca silencio)", async () => {
      vi.useFakeTimers();
      const fetchImpl: HttpFetchLike = () => new Promise(() => {}); // nunca resuelve
      const promise = fetchWithTimeout(fetchImpl, "https://api.example.com/hang", undefined, 500);
      const assertion = expect(promise).rejects.toMatchObject({
        name: "HttpTimeoutError",
        code: "http_timeout",
        timeoutMs: 500,
      });
      await vi.advanceTimersByTimeAsync(600);
      await assertion;
    });

    it("el timer se limpia: tras un fetch exitoso no queda handle colgado", async () => {
      vi.useFakeTimers();
      const clearSpy = vi.spyOn(globalThis, "clearTimeout");
      const fetchImpl: HttpFetchLike = async () => fakeResponse();
      await fetchWithTimeout(fetchImpl, "https://api.example.com/y", undefined, 60_000);
      expect(clearSpy).toHaveBeenCalled();
      clearSpy.mockRestore();
    });

    it("si el fetch resuelve DESPUÉS del timeout, su resultado se descarta y el error queda", async () => {
      vi.useFakeTimers();
      let resolveLate: (v: ReturnType<typeof fakeResponse>) => void = () => {};
      const fetchImpl: HttpFetchLike = () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        });
      const promise = fetchWithTimeout(fetchImpl, "https://api.example.com/late", undefined, 500);
      const assertion = expect(promise).rejects.toBeInstanceOf(HttpTimeoutError);
      await vi.advanceTimersByTimeAsync(600);
      await assertion;
      resolveLate(fakeResponse()); // no debe lanzar unhandled rejection
      await Promise.resolve();
    });

    it("HttpTimeoutError redacta el query string (anti-filtración AGP-057)", () => {
      const err = new HttpTimeoutError("https://api.example.com/pay?api_key=SECRETO&x=1", 1500);
      expect(err.message).toContain("https://api.example.com/pay");
      expect(err.message).not.toContain("SECRETO");
      expect(err.message).not.toContain("api_key");
      expect(err.message).toContain("1500");
    });

    it("URL no parseable → placeholder, sin cruzar", () => {
      const err = new HttpTimeoutError("notaurl", 100);
      expect(err.message).toContain("<unparseable-url>");
    });
  });

  describe("resolveHttpTimeoutMs — fail-safe, no fail-open", () => {
    it("default 15s sin env", () => {
      expect(resolveHttpTimeoutMs({} as NodeJS.ProcessEnv)).toBe(DEFAULT_HTTP_TIMEOUT_MS);
      expect(resolveHttpTimeoutMs({ PHANTOM_HTTP_TIMEOUT_MS: "" } as NodeJS.ProcessEnv)).toBe(DEFAULT_HTTP_TIMEOUT_MS);
    });

    it("valor válido entero (se trunca)", () => {
      expect(resolveHttpTimeoutMs({ PHANTOM_HTTP_TIMEOUT_MS: "2500.7" } as NodeJS.ProcessEnv)).toBe(2500);
    });

    it("valores inválidos caen al default: 0, negativo, NaN, Infinity", () => {
      for (const bad of ["0", "-5", "abc", "Infinity", "1e999"]) {
        expect(resolveHttpTimeoutMs({ PHANTOM_HTTP_TIMEOUT_MS: bad } as NodeJS.ProcessEnv)).toBe(
          DEFAULT_HTTP_TIMEOUT_MS
        );
      }
    });
  });

  describe("timeoutErrorBody — envelope canónico para tools", () => {
    it("forma { error: { code, message, hint } } alineada con AGP-144", () => {
      const body = timeoutErrorBody("https://api.example.com/pay?secret=1", 3000);
      expect(body.error.code).toBe("http_timeout");
      expect(body.error.message).toContain("3000");
      expect(body.error.message).not.toContain("secret");
      expect(body.error.hint).toBe(HTTP_TIMEOUT_HINT);
      expect(JSON.parse(JSON.stringify(body))).toEqual(body); // serializable
    });
  });

  it("isHttpTimeoutError discrimina por clase", () => {
    expect(isHttpTimeoutError(new HttpTimeoutError("https://a.example", 1))).toBe(true);
    expect(isHttpTimeoutError(new Error("http_timeout: fake"))).toBe(false);
    expect(isHttpTimeoutError("http_timeout")).toBe(false);
    expect(isHttpTimeoutError(null)).toBe(false);
  });
});
