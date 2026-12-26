import { describe, expect, it } from "vitest";
import { DEFAULT_API_URL, resolveCliConfig } from "../src/config";
import { createMcpHandler } from "../src/server";
import pkg from "../package.json";

describe("phantom MCP server", () => {
  it("reports serverInfo.version from package.json (no version drift)", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = await handle({ jsonrpc: "2.0", id: 9, method: "initialize" });
    const result = res?.result as { serverInfo: { name: string; version: string } };
    expect(result.serverInfo.name).toBe("phantom-mcp-server");
    expect(result.serverInfo.version).toBe(pkg.version);
    expect(result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("lists the payment tools", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (res?.result as { tools: { name: string }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "phantom_register",
      "phantom_authorize_budget",
      "phantom_bind_identity",
      "quote_payment",
      "authorize_payment",
      "submit_payment",
      "verify_payment",
      "phantom_get_budget_status",
      "phantom_get_payment_status",
      "phantom_estimate_fee",
      // AGP-146: kill switch (benchmark Xenarch AGP-140) + consultas faltantes.
      "phantom_cancel",
      "phantom_get_receipt",
      // AGP-154: sesiones MPP (espejo de /v1/sessions, AGP-153).
      "phantom_create_session",
      "phantom_authorize_session",
      "phantom_session_status",
      "phantom_capture_session",
      "phantom_cancel_session",
      // AGP-162: verificación pagada de receipts de terceros (x402 + EIP-3009
      // con verificación fail-closed del reto 402 firmado).
      "phantom_verify_receipt_x402",
      "phantom_identity_proof",
    ]);
  });

  it("resolves production env config and sends PHANTOM_API_KEY upstream", async () => {
    // AGP-146: el config siempre resuelve httpTimeoutMs (default 15s) y
    // receiptVerifierUrl (default api.idphantom.com).
    // AGP-202: chainId siempre resuelto (default Base 8453) para sesiones.
    expect(resolveCliConfig([], {})).toEqual({
      apiUrl: DEFAULT_API_URL,
      chainId: 8453,
      funnelSource: "external",
      httpTimeoutMs: 15_000,
      receiptVerifierUrl: "https://api.idphantom.com",
    });
    expect(resolveCliConfig(["--api-url", "https://flag.test/"], { PHANTOM_API_URL: "https://env.test" })).toEqual({
      apiUrl: "https://flag.test",
      chainId: 8453,
      funnelSource: "external",
      httpTimeoutMs: 15_000,
      receiptVerifierUrl: "https://api.idphantom.com",
    });
    expect(resolveCliConfig([], { PHANTOM_HTTP_TIMEOUT_MS: "5000" }).httpTimeoutMs).toBe(5_000);
    expect(resolveCliConfig([], { PHANTOM_HTTP_TIMEOUT_MS: "garbage" }).httpTimeoutMs).toBe(15_000);
    expect(
      resolveCliConfig([], { PHANTOM_RECEIPT_VERIFIER_URL: "https://verifier.test/" }).receiptVerifierUrl
    ).toBe("https://verifier.test");
    expect(resolveCliConfig([], { PHANTOM_FUNNEL_SOURCE: "internal" }).funnelSource).toBe("internal");
    expect(() => resolveCliConfig([], { PHANTOM_API_URL: "http://evil.example.com" })).toThrow(/insecure/);
    expect(resolveCliConfig([], { PHANTOM_API_URL: "http://localhost:8787" }).apiUrl).toBe("http://localhost:8787");

    const calls: { url: string; init?: RequestInit }[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ verified: true }),
        };
      },
    });

    await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "verify_payment",
        arguments: { payment_intent_id: "pi_env" },
      },
    });

    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe("Bearer pk_live_test");
  });

  it("proxies quote_payment to the PHANTOM API", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test/",
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ payment_intent_id: "pi_123", status: "quoted" }),
        };
      },
    });

    const res = await handle({
      jsonrpc: "2.0",
      id: "call-1",
      method: "tools/call",
      params: {
        name: "quote_payment",
        arguments: {
          payer_wallet: "0x1111111111111111111111111111111111111111",
          recipient_wallet: "0x2222222222222222222222222222222222222222",
          asset_contract: "0x3333333333333333333333333333333333333333",
          amount: "1000000",
          chain_id: 84532,
          idempotency_key: "ik_test",
        },
      },
    });

    expect(calls[0].url).toBe("https://phantom.test/v1/quotes");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(((res?.result as { content: { text: string }[] }).content[0].text))).toMatchObject({
      payment_intent_id: "pi_123",
      status: "quoted",
    });
  });

  it("proxies verify_payment with receipt id", async () => {
    const calls: string[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: async (url) => {
        calls.push(url);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ verified: true }),
        };
      },
    });

    const res = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "verify_payment",
        arguments: { payment_intent_id: "pi_abc", receipt_id: "rcpt_abc" },
      },
    });

    expect(calls[0]).toBe("https://phantom.test/v1/receipts/verify?payment_intent_id=pi_abc&receipt_id=rcpt_abc");
    expect(JSON.parse(((res?.result as { content: { text: string }[] }).content[0].text))).toEqual({
      verified: true,
    });
  });
});
