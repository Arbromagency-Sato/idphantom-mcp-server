/**
 * AGP-144 (H-144-3) — parseResponse del MCP server ante cuerpos NO JSON.
 * Antes: JSON.parse crudo → cualquier 502 HTML del edge/proxy convertía la
 * tool en tool_error con "Unexpected token '<'...". Ahora: error accionable
 * con status HTTP + snippet acotado, en la misma forma que un error JSON de
 * la API (paridad con register.ts requestJson).
 */
import { describe, expect, it } from "vitest";
import { createMcpHandler } from "../src/server";

const html502 = "<html><head><title>502 Bad Gateway</title></head><body>upstream error</body></html>";

function handlerReturning(body: string, status = 502, ok = false) {
  return createMcpHandler({
    apiBaseUrl: "https://phantom.test",
    fetchImpl: async () => ({ ok, status, text: async () => body }),
  });
}

async function callVerify(handle: ReturnType<typeof createMcpHandler>) {
  return handle({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "verify_payment", arguments: { payment_intent_id: "pi_x" } },
  });
}

describe("AGP-144 — parseResponse tolera upstream no-JSON", () => {
  it("502 HTML → isError con código http_502 y snippet, sin SyntaxError", async () => {
    const res = await callVerify(handlerReturning(html502));
    const result = res?.result as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe("http_502");
    expect(payload.error.message).toContain("non-JSON");
    expect(payload.error.message).toContain("502");
    // Snippet acotado y normalizado (una sola línea).
    expect(payload.error.snippet.length).toBeLessThanOrEqual(160);
    expect(payload.error.snippet).not.toContain("\n");
    expect(payload.error.snippet).toContain("502 Bad Gateway");
    // Nada del SyntaxError opaco de antes.
    expect(JSON.stringify(payload)).not.toContain("Unexpected token");
  });

  it("200 con cuerpo no-JSON también degrada a isError (respuesta anómala)", async () => {
    const res = await callVerify(handlerReturning("OK", 200, true));
    const result = res?.result as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe("http_200");
  });

  it("JSON válido sigue pasando intacto (regresión del camino feliz)", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ verified: true, chain_confirmations: 3 }),
      }),
    });
    const res = await callVerify(handle);
    const result = res?.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ verified: true, chain_confirmations: 3 });
  });

  it("error JSON de la API conserva su shape (código y mensaje del servidor)", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ error: { code: "not_found", message: "intent not found" } }),
      }),
    });
    const res = await callVerify(handle);
    const result = res?.result as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe("not_found");
    expect(payload.error.message).toBe("intent not found");
  });
});
