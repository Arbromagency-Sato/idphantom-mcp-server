// AGP-146: timeouts fail-closed en TODOS los fetch del MCP (hallazgo del
// benchmark Xenarch AGP-140). Un fetch que cuelga debe producir un error
// http_timeout accionable — nunca una tool colgada ni un éxito silencioso.
import { describe, expect, it } from "vitest";
import { createMcpHandler, type JsonRpcResponse } from "../src/server";
import { requestJson } from "../src/register";

/** Fetch que cuelga para siempre (nunca resuelve). */
function hangingFetch(calls: { url: string }[]) {
  return async (url: string) => {
    calls.push({ url });
    return new Promise<never>(() => {});
  };
}

async function callTool(
  handle: ReturnType<typeof createMcpHandler>,
  name: string,
  args: Record<string, unknown>
): Promise<{ parsed: Record<string, unknown>; isError: boolean; elapsedMs: number }> {
  const start = Date.now();
  const res = (await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })) as JsonRpcResponse;
  const result = res.result as { content: { text: string }[]; isError?: boolean };
  return {
    parsed: JSON.parse(result.content[0].text) as Record<string, unknown>,
    isError: result.isError === true,
    elapsedMs: Date.now() - start,
  };
}

describe("AGP-146: timeout fail-closed en tools (getJson/postJson)", () => {
  it("un GET que cuelga devuelve http_timeout con hint (no se cuelga la tool)", async () => {
    const calls: { url: string }[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: hangingFetch(calls) as never,
    });

    const { parsed, isError, elapsedMs } = await callTool(handle, "phantom_get_budget_status", {});

    expect(isError).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
    const err = parsed.error as { message: string; hint?: string };
    expect(err.message).toContain("60 ms");
    expect(err.hint).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it("un POST que cuelga (submit_payment) devuelve http_timeout", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: hangingFetch([]) as never,
    });
    const { parsed, isError } = await callTool(handle, "submit_payment", { payment_intent_id: "pi_123" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
  });

  it("quote_payment también está cubierto (postJson genérico)", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: hangingFetch([]) as never,
    });
    const { parsed, isError } = await callTool(handle, "quote_payment", {
      payer_wallet: "0x00000000000000000000000000000000000000aa",
      recipient_wallet: "0x00000000000000000000000000000000000000bb",
      asset_contract: "0x00000000000000000000000000000000000000cc",
      amount: "1000000",
      chain_id: 8453,
      idempotency_key: "k1",
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
  });

  it("phantom_get_receipt (fetch al receipt verifier) también hace timeout fail-closed", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: hangingFetch([]) as never,
    });
    const { parsed, isError } = await callTool(handle, "phantom_get_receipt", {
      receipt_id: "0x" + "a1".repeat(32),
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
  });

  it("las respuestas normales no se afectan con el timeout configurado", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ configured: true, remaining: "5" }),
      }),
    });
    const { parsed, isError } = await callTool(handle, "phantom_get_budget_status", {});
    expect(isError).toBe(false);
    expect(parsed).toMatchObject({ remaining: "5" });
  });
});

describe("AGP-146: timeout en requestJson (register/budget/identity flows)", () => {
  it("requestJson rechaza con error http_timeout accionable", async () => {
    const start = Date.now();
    await expect(
      requestJson(hangingFetch([]) as never, "https://phantom.test/v1/register", { method: "POST" }, 60)
    ).rejects.toThrow(/http_timeout/);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("phantom_register manual mode con fetch colgado → tool_error con http_timeout en el mensaje", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 60,
      fetchImpl: hangingFetch([]) as never,
    });
    const { parsed, isError } = await callTool(handle, "phantom_register", {
      payer_wallet: "0x00000000000000000000000000000000000000aa",
    });
    expect(isError).toBe(true);
    // El flujo de registro usa requestJson, que lanza Error con el prefijo
    // http_timeout + hint; el envelope lo reporta como tool_error.
    expect(parsed).toMatchObject({ error: { code: "tool_error" } });
    expect((parsed.error as { message?: string }).message).toContain("http_timeout");
    expect((parsed.error as { message?: string }).message).toContain("PHANTOM_HTTP_TIMEOUT_MS");
  });

  it("el default de 15s se aplica cuando no se configura timeout", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: hangingFetch([]) as never,
    });
    const { parsed, isError, elapsedMs } = await callTool(handle, "phantom_get_budget_status", {});
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
    expect((parsed.error as { message?: string }).message).toContain("15000");
    expect(elapsedMs).toBeGreaterThanOrEqual(14_000);
  }, 20_000);
});
