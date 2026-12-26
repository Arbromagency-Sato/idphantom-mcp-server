// AGP-162: verificación fail-closed de la firma del reto 402 (cliente MCP).
// Cobertura:
//  - challenge bien formado firmado con clave de prueba → verifica ok
//    (el signer esperado se inyecta, como manda la tarea).
//  - challenge tampered (monto alterado) → rechazo, NUNCA se firma/paga.
//  - signer incorrecto (recover != signer esperado) → rechazo (MITM).
//  - expirado → rechazo.
//  - challenge ausente: strict on → "servidor sin firma: rehusado";
//    strict off → warning y continúa (transición).
//  - flujo end-to-end de la tool phantom_verify_receipt_x402 con fetch mock:
//    402 firmado → paga (X-Payment correcto, firma EIP-3009 verificable);
//    402 tampered → fail-closed con UN SOLO fetch (no se paga nunca).
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { createMcpHandler, type JsonRpcResponse } from "../src/server";
import {
  assertPhantom402Challenge,
  PHANTOM402_DOMAIN,
  PHANTOM402_TYPES,
  resolve402Strict,
  verifyPhantom402Challenge,
  type Phantom402Challenge,
} from "../src/verify402";
import { EIP3009_TYPES, extractRequirements, payVerifyReceipt } from "../src/x402pay";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NOW = 1_800_000_000;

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

/** Arma y firma un challenge bien formado con la clave de servicio de
 *  prueba. `messagePatch` simula tampering sobre el mensaje firmado. */
async function buildSignedChallenge(
  messagePatch: Record<string, unknown> = {},
  signerKey: string = SERVICE_KEY
): Promise<Phantom402Challenge> {
  const wallet = new ethers.Wallet(signerKey);
  const message = {
    resource: "POST /verify",
    payTo: PAY_TO,
    amount: "10000",
    asset: ASSET,
    expiresAt: String(NOW + 300),
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp162-test-salt")),
    network: "eip155:8453",
    ...messagePatch,
  };
  const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
  return { domain: { ...PHANTOM402_DOMAIN }, types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] }, message, signature, signer: wallet.address };
}

const REQUIREMENTS = { resource: "POST /verify", payTo: PAY_TO, amount: "10000", asset: ASSET };

/** Envelope x402 v2 como lo sirve el verifier + challenge AGP-161. */
function envelope402(challenge?: Phantom402Challenge, acceptsPatch: Record<string, unknown> = {}) {
  const body: Record<string, unknown> = {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: ASSET,
        amount: "10000",
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        ...acceptsPatch,
      },
    ],
    resource: { url: "https://api.idphantom.com/verify", description: "verify an agent payment receipt" },
    error: "X-Payment requerido",
  };
  if (challenge) body.challenge = challenge;
  return body;
}

describe("AGP-162: verifyPhantom402Challenge", () => {
  it("verifica ok un challenge bien formado (signer esperado inyectado)", async () => {
    const challenge = await buildSignedChallenge();
    const result = verifyPhantom402Challenge(challenge, REQUIREMENTS, {
      expectedSigner: EXPECTED_TEST_SIGNER,
      now: NOW,
    });
    expect(result.recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
  });

  it("rechaza el challenge default (sin inyección) porque el signer de prueba no es el de servicio", async () => {
    const challenge = await buildSignedChallenge();
    expect(() => verifyPhantom402Challenge(challenge, REQUIREMENTS, { now: NOW })).toThrowError(
      /firmante .* no es el servicio esperado/
    );
  });

  it("rechaza challenge tampered: monto alterado tras la firma", async () => {
    const challenge = await buildSignedChallenge();
    // MITM cambia el monto en el JSON que ve el pagador.
    challenge.message.amount = "999999999";
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    ).toThrowError(/recoverAddress .*!= signer declarado/);
  });

  it("rechaza cuando el monto firmado no coincide con los payment-requirements", async () => {
    const challenge = await buildSignedChallenge(); // firmado por 10000
    expect(() =>
      verifyPhantom402Challenge(
        challenge,
        { ...REQUIREMENTS, amount: "20000" },
        { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }
      )
    ).toThrowError(/amount 10000 != payment-requirements 20000/);
  });

  it("rechaza challenge firmado por otra clave (signer incorrecto / MITM re-firma el reto)", async () => {
    const attackerKey = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
    const challenge = await buildSignedChallenge({}, attackerKey);
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    ).toThrowError(/no es el servicio esperado/);
  });

  it("rechaza challenge expirado (expiresAt <= ahora)", async () => {
    const challenge = await buildSignedChallenge({ expiresAt: String(NOW - 1) });
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    ).toThrowError(/expirado/);
  });

  it("rechaza resource que no coincide con el path pagado", async () => {
    const challenge = await buildSignedChallenge({ resource: "POST /verify" });
    expect(() =>
      verifyPhantom402Challenge(
        challenge,
        { ...REQUIREMENTS, resource: "POST /other" },
        { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }
      )
    ).toThrowError(/resource .* != path pagado/);
  });

  it("rechaza domain alterado (chainId distinto del congelado)", async () => {
    const challenge = await buildSignedChallenge();
    challenge.domain = { ...challenge.domain, chainId: 1 };
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    ).toThrowError(/domain != contrato PHANTOM-402/);
  });

  it("rechaza signature malformada (no 65 bytes)", async () => {
    const challenge = await buildSignedChallenge();
    challenge.signature = "0x1234";
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    ).toThrowError(/65 bytes/);
  });
});

describe("AGP-162: assertPhantom402Challenge (strict PHANTOM_402_STRICT)", () => {
  it("challenge ausente + strict on → error 'servidor sin firma: rehusado' (fail-closed)", () => {
    expect(() =>
      assertPhantom402Challenge(undefined, REQUIREMENTS, { strict: true })
    ).toThrowError(/servidor sin firma: rehusado/);
  });

  it("challenge ausente + strict off → warning y continúa (transición AGP-161)", () => {
    const result = assertPhantom402Challenge(undefined, REQUIREMENTS, { strict: false });
    expect(result.ok).toBe(false);
    expect(result.warning).toMatch(/PHANTOM_402_STRICT=false/);
  });

  it("resolve402Strict: default true; solo el literal 'false' relaja", () => {
    expect(resolve402Strict({})).toBe(true);
    expect(resolve402Strict({ PHANTOM_402_STRICT: "" })).toBe(true);
    expect(resolve402Strict({ PHANTOM_402_STRICT: "true" })).toBe(true);
    expect(resolve402Strict({ PHANTOM_402_STRICT: "garbage" })).toBe(true);
    expect(resolve402Strict({ PHANTOM_402_STRICT: "FALSE" })).toBe(false);
    expect(resolve402Strict({ PHANTOM_402_STRICT: "false" })).toBe(false);
  });
});

describe("AGP-162: extractRequirements (envelope x402 v2)", () => {
  it("extrae accepts[0] válido", () => {
    const r = extractRequirements(envelope402());
    expect(r).toMatchObject({ network: "eip155:8453", asset: ASSET, amount: "10000", payTo: PAY_TO });
  });

  it("rechaza envelope sin accepts[]", () => {
    const r = extractRequirements({ x402Version: 2 });
    expect(r).toHaveProperty("error");
  });

  it("rechaza amount no numérico", () => {
    const r = extractRequirements(envelope402(undefined, { amount: "abc" }));
    expect(r).toHaveProperty("error");
  });
});

describe("AGP-162: payVerifyReceipt (flujo completo con fetch mock)", () => {
  const receipt = { paymentIntentId: "pi_test", payer: new ethers.Wallet(PAYER_KEY).address, recipient: PAY_TO, token: ASSET, amount: "10000", platformFee: "0", maximumTotalAuthorized: "10000", nonce: "1", expiresAt: String(NOW + 300), signature: "0x" + "ab".repeat(65) };
  const env = (strict: boolean): NodeJS.ProcessEnv => ({ PHANTOM_402_STRICT: String(strict) });

  it("402 firmado ok → verifica el challenge, firma EIP-3009 y reintenta con X-Payment", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const payer = new ethers.Wallet(PAYER_KEY);
    const fetchImpl = fakeFetch(calls, (url, init) => {
      if (calls.length === 1) {
        return { ok: false, status: 402, body: envelope402(challenge) };
      }
      // Segundo call: validar el X-Payment contra el reto verificado.
      const headers = init?.headers as Record<string, string>;
      const decoded = JSON.parse(Buffer.from(headers["X-Payment"], "base64").toString("utf8"));
      expect(decoded.x402Version).toBe(2);
      expect(decoded.payload.authorization.to).toBe(PAY_TO);
      expect(decoded.payload.authorization.value).toBe("10000");
      const recovered = ethers.verifyTypedData(
        { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: ASSET },
        EIP3009_TYPES,
        decoded.payload.authorization,
        decoded.payload.signature
      );
      expect(recovered.toLowerCase()).toBe(payer.address.toLowerCase());
      // El alias PAYMENT-SIGNATURE lleva el mismo header (lección AGP-085).
      expect(headers["PAYMENT-SIGNATURE"]).toBe(headers["X-Payment"]);
      expect(url).toBe("https://api.idphantom.com/verify");
      return { ok: true, status: 200, body: { verdict: "valid", receipt: { verified: true } } };
    });

    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: env(true),
    });
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("402 tampered (monto cambiado) → fail-closed: error y UN SOLO fetch (nunca paga)", async () => {
    const challenge = await buildSignedChallenge();
    challenge.message.amount = "999999999"; // MITM altera el monto tras la firma
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: envelope402(challenge) }));

    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: env(true),
    });
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("challenge_signature_invalid");
    expect(calls).toHaveLength(1); // NUNCA llegó al paso de firma/pago.
  });

  it("402 sin challenge + strict on → 'servidor sin firma: rehusado' y no paga", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: envelope402() }));
    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      env: env(true),
    });
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("challenge_missing");
    expect(body.error.message).toMatch(/servidor sin firma: rehusado/);
    expect(calls).toHaveLength(1);
  });

  it("402 sin challenge + strict off → warning y paga (transición)", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () =>
      calls.length === 1
        ? { ok: false, status: 402, body: envelope402() }
        : { ok: true, status: 200, body: { verdict: "valid" } }
    );
    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      env: env(false),
    });
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(result.warning).toMatch(/PHANTOM_402_STRICT=false/);
    expect(calls).toHaveLength(2);
  });

  it("reintento que vuelve a 402 → x402_spoofed (el reto cambió tras la firma)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: envelope402(challenge) }));
    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: env(true),
    });
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("x402_spoofed");
    expect(calls).toHaveLength(2);
  });
});

describe("AGP-162: tool phantom_verify_receipt_x402", () => {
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

  it("tools/list la expone con schema y anotaciones correctas", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonRpcResponse;
    const tools = (res.result as { tools: { name: string; inputSchema: { required?: string[] }; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[] }).tools;
    const tool = tools.find((t) => t.name === "phantom_verify_receipt_x402");
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.required).toEqual(["receipt"]);
    expect(tool?.annotations.readOnlyHint).toBe(false);
    expect(tool?.annotations.destructiveHint).toBe(false);
  });

  it("sin PHANTOM_PAYER_PRIVATE_KEY → config_required (fail-closed)", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const { parsed, isError } = await callTool(handle, "phantom_verify_receipt_x402", {
      receipt: { paymentIntentId: "pi_x" },
    });
    expect(isError).toBe(true);
    expect(parsed.error).toMatchObject({ code: "config_required" });
  });

  it("receipt que no es objeto → validation_error", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test", payerPrivateKey: PAYER_KEY });
    const { parsed, isError } = await callTool(handle, "phantom_verify_receipt_x402", {
      receipt: "not-an-object",
    });
    expect(isError).toBe(true);
    expect(parsed.error).toMatchObject({ code: "validation_error" });
  });

  it("end-to-end: challenge firmado por otra clave → la tool rechaza (signer fijo del servicio, no inyectable)", async () => {
    const challenge = await buildSignedChallenge(); // clave de prueba, NO la wallet de servicio real
    process.env.PHANTOM_402_STRICT = "true";
    try {
      const calls: RecordedCall[] = [];
      const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: envelope402(challenge) }));
      const handle = createMcpHandler({
        apiBaseUrl: "https://phantom.test",
        payerPrivateKey: PAYER_KEY,
        fetchImpl,
        receiptVerifierUrl: "https://api.idphantom.com",
      });
      const { parsed, isError } = await callTool(handle, "phantom_verify_receipt_x402", {
        receipt: { paymentIntentId: "pi_tool" },
      });
      expect(isError).toBe(true);
      expect(parsed.error).toMatchObject({ code: "challenge_signer_mismatch" });
      expect(calls).toHaveLength(1); // fail-closed: nunca firmó ni pagó
    } finally {
      delete process.env.PHANTOM_402_STRICT;
    }
  });

  it("end-to-end: 402 sin challenge + PHANTOM_402_STRICT=false → paga con warning (transición)", async () => {
    process.env.PHANTOM_402_STRICT = "false";
    try {
      const calls: RecordedCall[] = [];
      const fetchImpl = fakeFetch(calls, () =>
        calls.length === 1
          ? { ok: false, status: 402, body: envelope402() }
          : { ok: true, status: 200, body: { verdict: "valid" } }
      );
      const handle = createMcpHandler({
        apiBaseUrl: "https://phantom.test",
        payerPrivateKey: PAYER_KEY,
        fetchImpl,
        receiptVerifierUrl: "https://api.idphantom.com",
      });
      const { parsed, isError } = await callTool(handle, "phantom_verify_receipt_x402", {
        receipt: { paymentIntentId: "pi_tool" },
      });
      expect(isError).toBe(false);
      expect(parsed).toMatchObject({ verdict: "valid" });
      expect(calls).toHaveLength(2);
    } finally {
      delete process.env.PHANTOM_402_STRICT;
    }
  });
});
