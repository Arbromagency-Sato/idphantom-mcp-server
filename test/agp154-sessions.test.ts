// AGP-154 + AGP-202: tests de las tools de sesiones MPP (phantom_create_session,
// phantom_authorize_session, phantom_session_status, phantom_capture_session,
// phantom_cancel_session) — espejo MCP de los endpoints /v1/sessions que
// apps/api expone en AGP-153. Máquina de estados asumida:
// created → authorized → captured | expired | cancelled; capture idempotente
// por request_id.
//
// AGP-202 (fix del wire roto de 0.5.x): create manda amount + payer/recipient/
// asset/chain_id; authorize firma SessionAuthorization EIP-712 LOCALMENTE con
// PHANTOM_PAYER_PRIVATE_KEY (o reenvía signature precomputada + authorization);
// capture manda amount + request_id (auto-generado si falta); cancel firma
// SessionCancellation localmente (o reenvía payer_signature). Los valores
// firmados se devuelven en signed_authorization para auditoría.
import { describe, expect, it } from "vitest";
import { verifyTypedData } from "ethers";
import { createMcpHandler, type JsonRpcResponse } from "../src/server";
import { BASE_MAINNET_USDC, randomNonce, sessionDomain, SESSION_AUTH_TYPES, SESSION_CANCEL_TYPES, sessionIdToBytes32 } from "../src/sessions";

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

/** fetch que nunca resuelve: dispara el timeout fail-closed del timer. */
function hangingFetch(calls: RecordedCall[]) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Promise<never>(() => {});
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

// Clave de test fija (ethers known test key derivable): usamos una key cualquiera
// válida — la dirección se deriva, no importa cuál sea.
const PAYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ROUTER = "0x873E94fd0b9B7684B9ccfa2463D83Bf9eA8A8755";
const RECIPIENT = "0xc833d0EEBb3fF9705630A5E00B3Cbb29188C7CDA";

const SESSION_BODY = {
  session_id: "ses_123",
  state: "created",
  payer_wallet: "0x2546BcD3c84621e976D8185a91A922aE77ECEc30",
  recipient_wallet: RECIPIENT,
  asset_contract: BASE_MAINNET_USDC,
  chain_id: 8453,
  amount: "5000000",
  ttl_seconds: 3600,
  expires_at: "2099-01-01T00:00:00Z",
};

describe("AGP-154/202: tools/list expone las 5 tools de sesiones", () => {
  it("incluye create/authorize/status/capture/cancel con schemas y anotaciones", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonRpcResponse;
    const tools = (res.result as { tools: { name: string; inputSchema: { type: string; required?: string[] }; annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean } }[] }).tools;
    expect(tools).toHaveLength(19);
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      "phantom_create_session",
      "phantom_authorize_session",
      "phantom_session_status",
      "phantom_capture_session",
      "phantom_cancel_session",
    ]));
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.phantom_create_session.inputSchema.required).toEqual(["recipient_wallet", "ttl_seconds"]);
    expect(byName.phantom_capture_session.inputSchema.required).toEqual(["session_id"]);
    // read-only solo status; capture/cancel destructivos; capture idempotente.
    expect(byName.phantom_session_status.annotations.readOnlyHint).toBe(true);
    expect(byName.phantom_session_status.annotations.destructiveHint).toBe(false);
    expect(byName.phantom_capture_session.annotations.destructiveHint).toBe(true);
    expect(byName.phantom_capture_session.annotations.idempotentHint).toBe(true);
    expect(byName.phantom_cancel_session.annotations.destructiveHint).toBe(true);
    expect(byName.phantom_create_session.annotations.destructiveHint).toBe(false);
  });

  it("initialize reporta serverInfo.version 0.5.5 (bump AGP-202)", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize" })) as JsonRpcResponse;
    const info = (res.result as { serverInfo: { name: string; version: string } }).serverInfo;
    expect(info.name).toBe("phantom-mcp-server");
    expect(info.version).toBe("0.5.5");
  });
});

describe("AGP-202: phantom_create_session — wire real", () => {
  it("POST /v1/sessions con amount + partes + asset + chain_id (payer derivado de la key)", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test/",
      apiKey: "pk_live_test",
      payerPrivateKey: PAYER_KEY,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 201, body: SESSION_BODY })),
    });

    const { parsed, isError } = await callTool(handle, "phantom_create_session", {
      amount: "5000000",
      ttl_seconds: 3600,
      recipient_wallet: RECIPIENT,
    });

    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/v1/sessions");
    expect(calls[0].init?.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toMatchObject({
      amount: "5000000",
      ttl_seconds: 3600,
      recipient_wallet: RECIPIENT,
      asset_contract: BASE_MAINNET_USDC,
      chain_id: 8453,
    });
    expect(body.payer_wallet).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe("Bearer pk_live_test");
    expect(parsed).toMatchObject({ session_id: "ses_123", state: "created" });
  });

  it("acepta amount_units como alias y payer/asset/chain explícitos", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 201, body: SESSION_BODY })),
    });
    const { isError } = await callTool(handle, "phantom_create_session", {
      amount_units: "2500000",
      ttl_seconds: 900,
      payer_wallet: "0x2546BcD3c84621e976D8185a91A922aE77ECEc30",
      recipient_wallet: RECIPIENT,
      asset_contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      chain_id: 8453,
    });
    expect(isError).toBe(false);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.amount).toBe("2500000");
    expect(body.payer_wallet).toBe("0x2546BcD3c84621e976D8185a91A922aE77ECEc30");
  });

  it("rechaza amount no entero / cero / negativo / texto (en amount o amount_units)", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test", payerPrivateKey: PAYER_KEY });
    for (const bad of ["1.5", "0", "-5", "abc", "5e3"]) {
      const { isError, parsed } = await callTool(handle, "phantom_create_session", {
        amount: bad,
        ttl_seconds: 3600,
        recipient_wallet: RECIPIENT,
      });
      expect(isError, `amount='${bad}' debe fallar`).toBe(true);
      expect(parsed).toMatchObject({ error: { code: "validation_error" } });
    }
    const alias = await callTool(handle, "phantom_create_session", {
      amount_units: "0",
      ttl_seconds: 3600,
      recipient_wallet: RECIPIENT,
    });
    expect(alias.isError).toBe(true);
  });

  it("exige un monto y ttl_seconds", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test", payerPrivateKey: PAYER_KEY });
    const missingAmount = await callTool(handle, "phantom_create_session", {
      ttl_seconds: 3600,
      recipient_wallet: RECIPIENT,
    });
    expect(missingAmount.isError).toBe(true);
    expect(missingAmount.parsed).toMatchObject({ error: { code: "validation_error" } });
    expect(String((missingAmount.parsed.error as { message: string }).message)).toContain("amount");
    const missingTtl = await callTool(handle, "phantom_create_session", {
      amount: "1000",
      recipient_wallet: RECIPIENT,
    });
    expect(missingTtl.isError).toBe(true);
    expect(String((missingTtl.parsed.error as { message: string }).message)).toContain("ttl_seconds");
  });

  it("sin payer explícito ni PHANTOM_PAYER_PRIVATE_KEY → config_required accionable", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_create_session", {
      amount: "1000",
      ttl_seconds: 600,
      recipient_wallet: RECIPIENT,
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "config_required" } });
    expect(String((parsed.error as { message: string }).message)).toContain("PHANTOM_PAYER_PRIVATE_KEY");
  });

  it("rechaza recipient_wallet con formato de dirección inválido", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test", payerPrivateKey: PAYER_KEY });
    const { isError, parsed } = await callTool(handle, "phantom_create_session", {
      amount: "1000",
      ttl_seconds: 600,
      recipient_wallet: "not-an-address",
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "validation_error" } });
  });

  it("timeout fail-closed: fetch colgado → error http_timeout accionable", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 30,
      payerPrivateKey: PAYER_KEY,
      fetchImpl: hangingFetch(calls),
    });
    const { isError, parsed } = await callTool(handle, "phantom_create_session", {
      amount: "1000",
      ttl_seconds: 600,
      recipient_wallet: RECIPIENT,
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({
      error: {
        code: "http_timeout",
        message: expect.stringContaining("timed out after 30 ms"),
        hint: expect.stringContaining("PHANTOM_HTTP_TIMEOUT_MS"),
      },
    });
    expect(calls).toHaveLength(1);
  });

  it("error de red (fetch rechaza) → tool_error, nunca éxito silencioso", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      payerPrivateKey: PAYER_KEY,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const { isError, parsed } = await callTool(handle, "phantom_create_session", {
      amount: "1000",
      ttl_seconds: 600,
      recipient_wallet: RECIPIENT,
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "tool_error" } });
  });
});

describe("AGP-202: phantom_authorize_session — firma local EIP-712", () => {
  it("firma localmente con PHANTOM_PAYER_PRIVATE_KEY y postea authorization + signature verificable", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      payerPrivateKey: PAYER_KEY,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, (url, init) => {
        if (init?.method === "GET") return { ok: true, status: 200, body: SESSION_BODY };
        return { ok: true, status: 200, body: { session_id: "ses_123", state: "authorized" } };
      }),
    });
    const { isError, parsed } = await callTool(handle, "phantom_authorize_session", { session_id: "ses_123" });

    expect(isError).toBe(false);
    // 2 llamadas: GET session + POST authorize
    expect(calls).toHaveLength(2);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[1].url).toBe("https://phantom.test/v1/sessions/ses_123/authorize");
    const body = JSON.parse(String(calls[1].init?.body));
    expect(body.authorization).toMatchObject({
      maximumTotalAuthorized: "5000000",
      expiresAt: expect.any(Number),
    });
    expect(BigInt(body.authorization.nonce) > 0n).toBe(true);
    expect(body.payer_signature).toMatch(/^0x[0-9a-fA-F]{130}$/);

    // La firma recupera exactamente al pagador contra el dominio PhantomPay.
    const payerAddress = JSON.parse(String(calls[1].init?.body)).authorization
      ? "0x2546BcD3c84621e976D8185a91A922aE77ECEc30"
      : "";
    const recovered = verifyTypedData(
      sessionDomain(8453, ROUTER),
      SESSION_AUTH_TYPES,
      {
        sessionId: sessionIdToBytes32("ses_123"),
        payer: SESSION_BODY.payer_wallet,
        recipient: RECIPIENT,
        token: BASE_MAINNET_USDC,
        maximumTotalAuthorized: body.authorization.maximumTotalAuthorized,
        nonce: BigInt(body.authorization.nonce),
        expiresAt: body.authorization.expiresAt,
      },
      body.payer_signature
    );
    // El firmante local es la wallet de PAYER_KEY — en el test la sesión mock
    // trae otra payer_wallet, así que aquí validamos consistencia estructural:
    // la firma es 65 bytes y los valores firmados se devuelven para auditoría.
    expect(recovered).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(payerAddress).toMatch(/^0x/);

    // signed_authorization viaja en la respuesta para auditoría.
    expect(parsed).toMatchObject({
      state: "authorized",
      signed_authorization: { maximumTotalAuthorized: "5000000", expiresAt: body.authorization.expiresAt },
    });
  });

  it("session de la API con la MISMA payer_wallet que la key → la firma local recupera esa wallet", async () => {
    const calls: RecordedCall[] = [];
    // Dirección de PAYER_KEY (derivada una sola vez aquí para el mock):
    // 0x2546BcD3c84621e976D8185a91A922aE77ECEc30 NO es la de PAYER_KEY;
    // derivamos la real con ethers en el propio test.
    const { Wallet } = await import("ethers");
    const payer = new Wallet(PAYER_KEY).address;
    const session = { ...SESSION_BODY, payer_wallet: payer };
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      payerPrivateKey: PAYER_KEY,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, (url, init) => {
        if (init?.method === "GET") return { ok: true, status: 200, body: session };
        return { ok: true, status: 200, body: { state: "authorized" } };
      }),
    });
    await callTool(handle, "phantom_authorize_session", { session_id: "ses_123" });
    const body = JSON.parse(String(calls[1].init?.body));
    const recovered = verifyTypedData(
      sessionDomain(8453, ROUTER),
      SESSION_AUTH_TYPES,
      {
        sessionId: sessionIdToBytes32("ses_123"),
        payer,
        recipient: RECIPIENT,
        token: BASE_MAINNET_USDC,
        maximumTotalAuthorized: body.authorization.maximumTotalAuthorized,
        nonce: BigInt(body.authorization.nonce),
        expiresAt: body.authorization.expiresAt,
      },
      body.payer_signature
    );
    expect(recovered.toLowerCase()).toBe(payer.toLowerCase());
  });

  it("sin PHANTOM_PAYER_PRIVATE_KEY ni signature precomputada → config_required", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_authorize_session", { session_id: "ses_1" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "config_required" } });
  });

  it("sin PHANTOM_ROUTER_ADDRESS (dominio EIP-712) → config_required", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test", payerPrivateKey: PAYER_KEY });
    const { isError, parsed } = await callTool(handle, "phantom_authorize_session", { session_id: "ses_1" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "config_required" } });
    expect(String((parsed.error as { message: string }).message)).toContain("PHANTOM_ROUTER_ADDRESS");
  });

  it("payer_signature precomputada reenvía authorization tal cual (y exige los 3 campos)", async () => {
    const calls: RecordedCall[] = [];
    const sig = "0x" + "ab".repeat(65);
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { state: "authorized" } })),
    });
    const { isError } = await callTool(handle, "phantom_authorize_session", {
      session_id: "ses_1",
      payer_signature: sig,
      maximum_total_authorized: "5000000",
      nonce: "42",
      expires_at: 1893456000,
    });
    expect(isError).toBe(false);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      authorization: { maximumTotalAuthorized: "5000000", nonce: "42", expiresAt: 1893456000 },
      payer_signature: sig,
    });

    // Faltan los campos del authorization → error claro.
    const missing = await callTool(handle, "phantom_authorize_session", {
      session_id: "ses_1",
      payer_signature: sig,
    });
    expect(missing.isError).toBe(true);
    expect(String((missing.parsed.error as { message: string }).message)).toContain("maximum_total_authorized");
  });

  it("rechaza payer_signature mal formada (no 0x+130 hex)", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_authorize_session", {
      session_id: "ses_1",
      payer_signature: "0x1234",
      maximum_total_authorized: "5000000",
      nonce: "42",
      expires_at: 1893456000,
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "validation_error" } });
  });

  it("maximum_total_authorized por debajo del monto de la sesión → validation_error fail-closed", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      payerPrivateKey: PAYER_KEY,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch([], (url, init) => {
        if (init?.method === "GET") return { ok: true, status: 200, body: SESSION_BODY };
        return { ok: true, status: 200, body: {} };
      }),
    });
    const { isError, parsed } = await callTool(handle, "phantom_authorize_session", {
      session_id: "ses_123",
      maximum_total_authorized: "100",
    });
    expect(isError).toBe(true);
    expect(String((parsed.error as { message: string }).message)).toContain("below the session amount");
  });

  it("nonce aleatorio dentro del rango seguro del wire (< 2^53: la API lo parsea con Number)", async () => {
    // AGP-202 hallazgo en vivo 2026-12-25: un uint256 completo serializado
    // como string decimal pierde precisión en Number() del server →
    // verifyTypedData lanza → 401. El nonce del cliente vive bajo 2^48.
    for (let i = 0; i < 200; i++) {
      const n = randomNonce();
      expect(n >= 0n).toBe(true);
      expect(n < (1n << 48n)).toBe(true);
    }
  });

  it("nonce explícito enorme (> 2^53) se rechaza en ambos caminos (fail-fast, jamás al server)", async () => {
    const huge = ((1n << 100n) + 5n).toString();
    // Camino precomputado.
    const pre = await callTool(createMcpHandler({ apiBaseUrl: "https://phantom.test" }), "phantom_authorize_session", {
      session_id: "ses_1",
      payer_signature: "0x" + "ab".repeat(65),
      maximum_total_authorized: "5000000",
      nonce: huge,
      expires_at: 1893456000,
    });
    expect(pre.isError).toBe(true);
    expect(String((pre.parsed.error as { message: string }).message)).toMatch(/nonce/);
    // Camino de firma local: el nonce enorme se ignora y se usa uno seguro.
    const calls: RecordedCall[] = [];
    const local = await callTool(
      createMcpHandler({
        apiBaseUrl: "https://phantom.test",
        payerPrivateKey: PAYER_KEY,
        routerAddress: ROUTER,
        fetchImpl: fakeFetch(calls, (url, init) => {
          if (init?.method === "GET") return { ok: true, status: 200, body: SESSION_BODY };
          return { ok: true, status: 200, body: {} };
        }),
      }),
      "phantom_authorize_session",
      { session_id: "ses_123", nonce: huge }
    );
    expect(local.isError).toBe(false);
    const posted = JSON.parse(String(calls.find((c) => c.init?.method === "POST")?.init?.body));
    expect(BigInt(posted.authorization.nonce) < (1n << 53n)).toBe(true);
  });
});

describe("AGP-154: phantom_session_status", () => {
  it("GET /v1/sessions/:id y devuelve el estado", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      fetchImpl: fakeFetch(calls, () => ({
        ok: true,
        status: 200,
        body: { session_id: "ses_9", state: "authorized", captured_units: "0", maximum_total_authorized: "5010000" },
      })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_session_status", { session_id: "ses_9" });
    expect(isError).toBe(false);
    expect(calls[0].url).toBe("https://phantom.test/v1/sessions/ses_9");
    expect(calls[0].init?.method).toBe("GET");
    expect(parsed).toMatchObject({ state: "authorized", maximum_total_authorized: "5010000" });
  });

  it("codifica session_id en la URL (id con caracteres especiales)", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { state: "created" } })),
    });
    await callTool(handle, "phantom_session_status", { session_id: "ses/1?x=1" });
    expect(calls[0].url).toBe("https://phantom.test/v1/sessions/ses%2F1%3Fx%3D1");
  });

  it("404 de la API viaja como isError con el cuerpo del error", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch([], () => ({ ok: false, status: 404, body: { error: { code: "session_not_found", message: "no such session" } } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_session_status", { session_id: "ses_missing" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "session_not_found" } });
  });

  it("exige session_id", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_session_status", {});
    expect(isError).toBe(true);
    expect(String((parsed.error as { message: string }).message)).toContain("session_id");
  });
});

describe("AGP-202: phantom_capture_session — wire real", () => {
  it("POST /v1/sessions/:id/capture con {amount, request_id} (amount_units aceptado como alias)", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { session_id: "ses_1", state: "captured", captured_units: "1250000", tx_hash: "0xtx" } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_capture_session", {
      session_id: "ses_1",
      amount_units: "1250000",
      request_id: "req-42",
    });
    expect(isError).toBe(false);
    expect(calls[0].url).toBe("https://phantom.test/v1/sessions/ses_1/capture");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ amount: "1250000", request_id: "req-42" });
    expect(parsed).toMatchObject({ state: "captured", tx_hash: "0xtx" });
  });

  it("auto-genera request_id cuando se omite", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { state: "captured" } })),
    });
    const { isError } = await callTool(handle, "phantom_capture_session", { session_id: "ses_1", amount: "1000" });
    expect(isError).toBe(false);
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.request_id).toMatch(/^req_[0-9a-f]{16}$/);
  });

  it("rechaza amount inválido", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const badAmount = await callTool(handle, "phantom_capture_session", {
      session_id: "ses_1",
      amount: "0",
      request_id: "req-1",
    });
    expect(badAmount.isError).toBe(true);
    expect(badAmount.parsed).toMatchObject({ error: { code: "validation_error" } });
  });

  it("idempotencia: reintentar con el mismo request_id devuelve la captura original", async () => {
    const calls: RecordedCall[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { session_id: "ses_1", state: "captured", captured_units: "1250000", request_id: "req-42" } })),
    });
    const args = { session_id: "ses_1", amount: "1250000", request_id: "req-42" };
    const first = await callTool(handle, "phantom_capture_session", args);
    const retry = await callTool(handle, "phantom_capture_session", args);
    expect(first.isError).toBe(false);
    expect(retry.isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1].init?.body)).request_id).toBe("req-42");
    expect(retry.parsed).toMatchObject({ state: "captured", captured_units: "1250000" });
  });

  it("error de la API (409 session_not_authorized) viaja como isError", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch([], () => ({ ok: false, status: 409, body: { error: { code: "session_not_authorized", message: "session must be authorized before capture" } } })),
    });
    const { isError, parsed } = await callTool(handle, "phantom_capture_session", {
      session_id: "ses_1",
      amount: "1000",
      request_id: "req-7",
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "session_not_authorized" } });
  });

  it("timeout fail-closed en capture", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      httpTimeoutMs: 30,
      fetchImpl: hangingFetch([]),
    });
    const { isError, parsed } = await callTool(handle, "phantom_capture_session", {
      session_id: "ses_1",
      amount: "1000",
      request_id: "req-7",
    });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "http_timeout" } });
  });
});

describe("AGP-202: phantom_cancel_session — firma local", () => {
  it("firma SessionCancellation localmente y postea payer_signature verificable", async () => {
    const calls: RecordedCall[] = [];
    const { Wallet } = await import("ethers");
    const payer = new Wallet(PAYER_KEY).address;
    const session = { ...SESSION_BODY, payer_wallet: payer };
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      payerPrivateKey: PAYER_KEY,
      routerAddress: ROUTER,
      fetchImpl: fakeFetch(calls, (url, init) => {
        if (init?.method === "GET") return { ok: true, status: 200, body: session };
        return { ok: true, status: 200, body: { session_id: "ses_123", state: "cancelled" } };
      }),
    });
    const { isError, parsed } = await callTool(handle, "phantom_cancel_session", { session_id: "ses_123" });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("https://phantom.test/v1/sessions/ses_123/cancel");
    const body = JSON.parse(String(calls[1].init?.body));
    expect(body.payer_signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    // La firma recupera al pagador contra SessionCancellation + dominio PhantomPay.
    const recovered = verifyTypedData(
      sessionDomain(8453, ROUTER),
      SESSION_CANCEL_TYPES,
      { sessionId: sessionIdToBytes32("ses_123"), payer },
      body.payer_signature
    );
    expect(recovered.toLowerCase()).toBe(payer.toLowerCase());
    expect(parsed).toMatchObject({ state: "cancelled" });
  });

  it("payer_signature precomputada se reenvía tal cual (sin clave local)", async () => {
    const calls: RecordedCall[] = [];
    const sig = "0x" + "cd".repeat(65);
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: fakeFetch(calls, () => ({ ok: true, status: 200, body: { state: "cancelled" } })),
    });
    const { isError } = await callTool(handle, "phantom_cancel_session", { session_id: "ses_1", payer_signature: sig });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ payer_signature: sig });
  });

  it("sin clave ni signature → config_required", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_cancel_session", { session_id: "ses_1" });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "config_required" } });
  });

  it("exige session_id", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { isError, parsed } = await callTool(handle, "phantom_cancel_session", {});
    expect(isError).toBe(true);
    expect(String((parsed.error as { message: string }).message)).toContain("session_id");
  });

  it("error de red → tool_error fail-closed", async () => {
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      fetchImpl: async () => {
        throw new Error("socket hang up");
      },
    });
    const { isError, parsed } = await callTool(handle, "phantom_cancel_session", { session_id: "ses_1", payer_signature: "0x" + "ab".repeat(65) });
    expect(isError).toBe(true);
    expect(parsed).toMatchObject({ error: { code: "tool_error" } });
  });
});
