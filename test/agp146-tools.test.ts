// AGP-146: tests de los tres tools nuevos (phantom_cancel, phantom_get_receipt,
// phantom_identity_proof) y del resource phantom://pricing. Kill switch del
// benchmark Xenarch AGP-140 + consultas de estado faltantes.
import { Wallet } from "ethers";
import { describe, expect, it } from "vitest";
import { createMcpHandler, type JsonRpcResponse } from "../src/server";
import { PRICING_RESOURCE_URI } from "../src/pricing";

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(calls: RecordedCall[], responder: (url: string, init?: RequestInit) => { ok: boolean; status: number; body: unknown }) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = responder(url, init);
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

describe("AGP-146: tools/list expone las 3 tools nuevas (10 → 13; 19 tras AGP-154/162)", () => {
  it("incluye phantom_cancel, phantom_get_receipt y phantom_identity_proof", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonRpcResponse;
    const tools = (res.result as { tools: { name: string; inputSchema: { type: string }; outputSchema: unknown }[] }).tools;
    expect(tools).toHaveLength(19);
    const names = tools.map((t) => t.name);
    expect(names).toContain("phantom_cancel");
    expect(names).toContain("phantom_get_receipt");
    expect(names).toContain("phantom_identity_proof");
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema).toBeDefined();
    }
  });
});

describe("AGP-146: phantom_cancel — modo quote_id", () => {
  const ROUTER = "0x0000000000000000000000000000000000000001";

  it("cancela con payer_signature precomputada y reporta el estado posterior", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      fetchImpl: fakeFetch(calls, (url) =>
        url.endsWith("/cancel")
          ? { ok: true, status: 200, body: { payment_intent_id: "pi_123", status: "expired" } }
          : { ok: true, status: 200, body: { payment_intent_id: "pi_123", payer_wallet: "0xabc" } }
      ),
    });

    const { parsed, isError } = await callTool(handle, "phantom_cancel", {
      quote_id: "pi_123",
      payer_signature: "0x" + "ab".repeat(65),
    });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://phantom.test/v1/quotes/pi_123");
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[1].url).toBe("https://phantom.test/v1/quotes/pi_123/cancel");
    const sent = JSON.parse(String(calls[1].init?.body)) as { payer_signature: string };
    expect(sent.payer_signature).toBe("0x" + "ab".repeat(65));
    expect(parsed).toMatchObject({
      confirmation: expect.any(String),
      cancelled: { quote: { quote_id: "pi_123", status_after: "expired" } },
    });
  });

  it("firma PaymentCancellation localmente con PHANTOM_PAYER_PRIVATE_KEY", async () => {
    const wallet = new Wallet("0x" + "11".repeat(32));
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      payerPrivateKey: wallet.privateKey,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, (url) =>
        url.endsWith("/cancel")
          ? { ok: true, status: 200, body: { payment_intent_id: "pi_9", status: "expired" } }
          : { ok: true, status: 200, body: { payment_intent_id: "pi_9", payer_wallet: wallet.address } }
      ),
    });

    const { isError } = await callTool(handle, "phantom_cancel", { quote_id: "pi_9" });

    expect(isError).toBe(false);
    const sent = JSON.parse(String(calls[1].init?.body)) as { payer_signature: string };
    expect(sent.payer_signature).toMatch(/^0x[0-9a-f]{130}$/);
  });

  it("rechaza cuando la clave del pagador no coincide con el payer del quote", async () => {
    const wallet = new Wallet("0x" + "22".repeat(32));
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      payerPrivateKey: wallet.privateKey,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch([], () => ({ ok: true, status: 200, body: { payment_intent_id: "pi_9", payer_wallet: "0x00000000000000000000000000000000000000aa" } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_cancel", { quote_id: "pi_9" });
    expect(isError).toBe(true);
    expect((parsed.error as { message?: string }).message).toContain("does not match the quote payer");
  });
});

describe("AGP-146: phantom_cancel — modo account_id (revocación)", () => {
  const ROUTER = "0x0000000000000000000000000000000000000001";

  it("revoca firmando localmente con PHANTOM_FUNDER_PRIVATE_KEY", async () => {
    const funder = new Wallet("0x" + "33".repeat(32));
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      funderPrivateKey: funder.privateKey,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { status: "revoked", account_id: "acc_1", remaining: "0" } })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_cancel", { account_id: "acc_1" });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/v1/agent-wallet/revoke");
    const sent = JSON.parse(String(calls[0].init?.body)) as {
      account_id: string;
      funder_wallet: string;
      nonce: string;
      expires_at: string;
      signature: string;
    };
    expect(sent.account_id).toBe("acc_1");
    expect(sent.funder_wallet).toBe(funder.address);
    expect(BigInt(sent.nonce)).toBeGreaterThan(0n);
    expect(Date.parse(sent.expires_at)).toBeGreaterThan(Date.now());
    expect(sent.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(parsed).toMatchObject({ cancelled: { agent_wallet: { account_id: "acc_1", status_after: "revoked" } } });
  });

  it("acepta signature + funder_wallet precomputadas sin clave local", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { status: "revoked", account_id: "acc_2", remaining: "0" } })),
    });
    const { isError } = await callTool(handle, "phantom_cancel", {
      account_id: "acc_2",
      signature: "0x" + "cd".repeat(65),
      funder_wallet: "0x00000000000000000000000000000000000000bb",
      nonce: "42",
      expires_in_minutes: 5,
    });
    expect(isError).toBe(false);
    const sent = JSON.parse(String(calls[0].init?.body)) as { funder_wallet: string; nonce: string; signature: string };
    expect(sent.funder_wallet).toBe("0x00000000000000000000000000000000000000bb");
    expect(sent.nonce).toBe("42");
    expect(sent.signature).toBe("0x" + "cd".repeat(65));
  });

  it("valida que al menos un modo esté presente", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_cancel", {});
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "validation_error" } });
  });

  it("corre ambos modos en secuencia cuando se pasan quote_id y account_id", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, (url) =>
        url.includes("/agent-wallet/revoke")
          ? { ok: true, status: 200, body: { status: "revoked" } }
          : url.endsWith("/cancel")
            ? { ok: true, status: 200, body: { status: "expired" } }
            : { ok: true, status: 200, body: { payment_intent_id: "pi_1", payer_wallet: "0xabc" } }
      ),
    });
    const { isError, parsed } = await callTool(handle, "phantom_cancel", {
      quote_id: "pi_1",
      payer_signature: "0x" + "ab".repeat(65),
      account_id: "acc_1",
      signature: "0x" + "cd".repeat(65),
      funder_wallet: "0x00000000000000000000000000000000000000bb",
    });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(3);
    expect(parsed).toMatchObject({ cancelled: { quote: {}, agent_wallet: {} } });
  });
});

describe("AGP-146: phantom_get_receipt", () => {
  const RECEIPT_ID = "0x" + "a1".repeat(32);

  it("consulta GET /receipt/:receiptId/status en el receipt verifier configurado", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      receiptVerifierUrl: "https://verifier.test/",
      fetchImpl: fakeFetch(calls, () => ({
        ok: true,
        status: 200,
        body: { receiptId: RECEIPT_ID, estado: "settled", settlementTx: "0xtx", block: 123 },
      })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_get_receipt", { receipt_id: RECEIPT_ID });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://verifier.test/receipt/${RECEIPT_ID}/status`);
    expect(calls[0].init?.method).toBe("GET");
    expect(parsed).toMatchObject({ receiptId: RECEIPT_ID, estado: "settled" });
  });

  it("usa el receipt verifier por default (api.idphantom.com) sin api key", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      fetchImpl: fakeFetch(calls, () => ({ ok: false, status: 404, body: { error: "receipt_no_encontrado" } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_get_receipt", { receipt_id: RECEIPT_ID });
    expect(isError).toBe(true);
    expect(calls[0].url).toBe(`https://api.idphantom.com/receipt/${RECEIPT_ID}/status`);
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBeUndefined();
    // El cuerpo del 404 del verifier viaja tal cual (JSON válido).
    expect(parsed).toEqual({ error: "receipt_no_encontrado" });
  });

  it("rechaza receipt_id con formato inválido", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_get_receipt", { receipt_id: "rc_123" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "validation_error" } });
  });
});

describe("AGP-146: phantom_identity_proof", () => {
  it("devuelve la pubkey derivada y la attestation address sin re-vincular", async () => {
    const wallet = new Wallet("0x" + "44".repeat(32));
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      identityPrivateKey: wallet.privateKey,
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { attestation_address: "0x00000000000000000000000000000000000000cc" } })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_identity_proof", { agent_id: "a2a://agent.example" });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/.well-known/phantom-identity.json");
    // Solo lectura: nunca toca POST /v1/identity/bind.
    expect(calls[0].init?.method).toBe("GET");
    expect(parsed).toMatchObject({
      public_key: wallet.address,
      attestation_address: "0x00000000000000000000000000000000000000cc",
      agent_id: "a2a://agent.example",
      domain: { name: "IDPHANTOM-AgentIdentity", version: "1" },
    });
    expect(String(parsed.note)).toContain("never re-binds");
  });

  it("degrada la attestation a null si el well-known falla", async () => {
    const wallet = new Wallet("0x" + "44".repeat(32));
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      identityPrivateKey: wallet.privateKey,
      fetchImpl: fakeFetch([], () => ({ ok: false, status: 503, body: { error: { code: "identity_attestation_not_configured" } } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_identity_proof", {});
    expect(isError).toBe(false);
    expect(parsed).toMatchObject({ public_key: wallet.address, attestation_address: null });
  });

  it("pide la clave de identidad si no está configurada", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_identity_proof", {});
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "config_required" } });
  });
});

describe("AGP-146: resource phantom://pricing", () => {
  it("resources/list lo anuncia y resources/read devuelve fee schedule y precios", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });

    const list = (await handle({ jsonrpc: "2.0", id: 1, method: "resources/list" })) as JsonRpcResponse;
    const resources = (list.result as { resources: { uri: string }[] }).resources;
    expect(resources.map((r) => r.uri)).toContain(PRICING_RESOURCE_URI);

    const read = (await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: PRICING_RESOURCE_URI },
    })) as JsonRpcResponse;
    const contents = (read.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe("application/json");
    const pricing = JSON.parse(contents[0].text) as Record<string, unknown>;
    // Valores leídos de los defaults del repo (api config + receipt-verify).
    expect(pricing.platform_fee).toMatchObject({ fee_bps: 50, min_fee_units: "10000", max_fee_cap_units: "10000000" });
    expect(pricing.verification_price).toMatchObject({ price_usdc_units: "10000" });
    expect(pricing.policy_limits).toMatchObject({ max_per_payment_usd: "50", max_per_day_usd: "500" });
  });

  it("resources/read rechaza URIs desconocidas", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "phantom://other" } })) as JsonRpcResponse;
    expect(res.error).toBeDefined();
    expect(res.error?.code).toBe(-32002);
  });
});
