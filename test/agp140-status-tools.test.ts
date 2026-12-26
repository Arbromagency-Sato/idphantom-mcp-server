// AGP-140: tests de los tres tools de consulta de estado añadidos tras el
// análisis de código de Xenarch (docs/proposals/agp140-xenarch-code-analysis.md).
// Todos read-only, contra endpoints ya existentes de la API.
import { describe, expect, it } from "vitest";
import { createMcpHandler, type JsonRpcResponse } from "../src/server";

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(calls: RecordedCall[], responder: (url: string) => { ok: boolean; status: number; body: unknown }) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = responder(url);
    return {
      ok: r.ok,
      status: r.status,
      text: async () => JSON.stringify(r.body),
    };
  };
}

async function callTool(
  handle: ReturnType<typeof createMcpHandler>,
  name: string,
  args: Record<string, unknown>
): Promise<{ parsed: Record<string, unknown>; isError: boolean }> {
  const res = (await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })) as JsonRpcResponse;
  const result = res.result as { content: { text: string }[]; isError?: boolean };
  return { parsed: JSON.parse(result.content[0].text) as Record<string, unknown>, isError: result.isError === true };
}

describe("AGP-140: phantom_get_budget_status", () => {
  it("proxies GET /v1/agent-wallet with the account api key", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test/",
      apiKey: "pk_live_test",
      fetchImpl: fakeFetch(calls, () => ({
        ok: true,
        status: 200,
        body: {
          configured: true,
          account_id: "acc_123",
          mode: "allocated",
          funder_wallet: "0xabc",
          allocated: "10000000",
          spent: "2500000",
          remaining: "7500000",
          daily_cap: "5000000",
          spent_today: "1000000",
        },
      })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_get_budget_status", {});

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/v1/agent-wallet");
    expect(calls[0].init?.method).toBe("GET");
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe("Bearer pk_live_test");
    expect(parsed).toMatchObject({ configured: true, remaining: "7500000", spent_today: "1000000" });
  });

  it("propagates API errors as isError", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch([], () => ({ ok: false, status: 401, body: { error: { code: "unauthorized", message: "api key required" } } })),
    });
    const { parsed, isError } = await callTool(handle, "phantom_get_budget_status", {});
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "unauthorized" } });
  });
});

describe("AGP-140: phantom_get_payment_status", () => {
  it("returns intent status only by default", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({
        ok: true,
        status: 200,
        body: { payment_intent_id: "pi_123", status: "submitted", transaction_hash: "0xdeadbeef" },
      })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_get_payment_status", { payment_intent_id: "pi_123" });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/v1/intents/pi_123");
    expect(parsed).toMatchObject({ payment_intent_id: "pi_123", status: "submitted" });
  });

  it("attaches the signed receipt when include_receipt=true", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, (url) =>
        url.endsWith("/receipt")
          ? { ok: true, status: 200, body: { receipt_id: "rc_1", signature: "0xsig" } }
          : { ok: true, status: 200, body: { payment_intent_id: "pi_123", status: "confirmed", transaction_hash: "0xdeadbeef" } }
      ),
    });

    const { parsed, isError } = await callTool(handle, "phantom_get_payment_status", {
      payment_intent_id: "pi_123",
      include_receipt: true,
    });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("https://phantom.test/v1/intents/pi_123/receipt");
    expect(parsed).toEqual({
      intent: { payment_intent_id: "pi_123", status: "confirmed", transaction_hash: "0xdeadbeef" },
      receipt: { receipt_id: "rc_1", signature: "0xsig" },
    });
  });

  it("reports receipt:null (not an error) when the receipt is not available yet", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch([], (url) =>
        url.endsWith("/receipt")
          ? { ok: false, status: 404, body: { error: { code: "not_found", message: "receipt not available yet" } } }
          : { ok: true, status: 200, body: { payment_intent_id: "pi_123", status: "submitted" } }
      ),
    });

    const { parsed, isError } = await callTool(handle, "phantom_get_payment_status", {
      payment_intent_id: "pi_123",
      include_receipt: true,
    });

    expect(isError).toBe(false);
    expect(parsed).toEqual({
      intent: { payment_intent_id: "pi_123", status: "submitted" },
      receipt: null,
      receipt_note: "receipt not available yet (intent not confirmed on-chain)",
    });
  });

  it("returns isError when the intent itself is not found", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch([], () => ({ ok: false, status: 404, body: { error: { code: "not_found", message: "intent not found" } } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_get_payment_status", { payment_intent_id: "pi_missing" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "not_found" } });
  });

  it("requires payment_intent_id", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "phantom_get_payment_status", arguments: {} },
    })) as JsonRpcResponse;
    const result = res.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: "tool_error" } });
  });
});

describe("AGP-140: phantom_estimate_fee", () => {
  it("proxies GET /v1/fees/estimate with the amount", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({
        ok: true,
        status: 200,
        body: { amount: "2500000", platform_fee: "12500", maximum_total_authorized: "2512500", fee_bps: 50, min_fee: "10000" },
      })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_estimate_fee", { amount: "2500000" });

    expect(isError).toBe(false);
    expect(calls[0].url).toBe("https://phantom.test/v1/fees/estimate?amount=2500000");
    expect(parsed).toMatchObject({ platform_fee: "12500", maximum_total_authorized: "2512500" });
  });

  it("rejects non-positive or non-integer amounts locally", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    for (const amount of ["0", "-5", "1.5", "abc"]) {
      const res = (await handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "phantom_estimate_fee", arguments: { amount } },
      })) as JsonRpcResponse;
      const result = res.result as { isError?: boolean; content: { text: string }[] };
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: "validation_error" } });
    }
  });
});
