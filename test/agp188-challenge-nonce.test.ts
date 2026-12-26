// AGP-188 — Challenge 402 endurecido (v2): nonce por reto anti replay,
// validez temporal (validAfter/validBefore del pago, validUntil de los
// términos) con buffer anti clock-drift, y binding pago↔reto
// (nonce EIP-3009 = keccak(challengeId, realm), patrón MPP evm/Types.ts:126).
//
// Cobertura:
//  - verificación v2: challenge bien formado → ok (version 2, challengeId,
//    paymentWindow); nonce reuse → challenge_nonce_reused; expiración por
//    validUntil/validBefore → challenge_expired; validAfter futuro →
//    challenge_not_yet_valid; TTL > 1h → challenge_ttl_too_long; ventanas
//    degeneradas → challenge_malformed; tampering → signature_invalid;
//    challenge mezclado (types v2 + domain v1) → domain_mismatch.
//  - binding: derivePaymentNonce determinista; assertPaymentBinding rechaza
//    el pago de OTRO reto (challenge_binding_mismatch) y acepta el propio.
//  - flujo payVerifyReceipt: v2 → paga con nonce ligado y dentro de la
//    ventana firmada; validBefore sin margen → fail-closed con 1 fetch;
//    nonce reuse entre pagos → challenge_nonce_reused; v1 (legacy) → paga
//    con nonce aleatorio + warning de deprecación (compatibilidad).
//  - un fallo de verificación NO marca el nonce (no envenena la cache).
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import {
  assertPaymentBinding,
  assertPhantom402Challenge,
  ChallengeVerifyError,
  createPhantom402NonceCache,
  derivePaymentNonce,
  MAX_CHALLENGE_TTL_SECONDS,
  PHANTOM402_DRIFT_BUFFER_SECONDS,
  PHANTOM402_PAYMENT_REALM,
  PHANTOM402_V2_DOMAIN,
  PHANTOM402_V2_TYPES,
  verifyPhantom402Challenge,
  type Phantom402ChallengeV2,
} from "../src/verify402";
import { EIP3009_TYPES, payVerifyReceipt } from "../src/x402pay";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NOW = 1_800_000_000;
const REQUIREMENTS = { resource: "POST /verify", payTo: PAY_TO, amount: "10000", asset: ASSET };

let nonceCounter = 0;
/** Nonce de challenge v2 determinista y distinto por llamada. */
function freshChallengeNonce(): string {
  nonceCounter += 1;
  return ethers.keccak256(ethers.toUtf8Bytes(`agp188-nonce-${nonceCounter}`));
}

/** Arma y firma un challenge v2. `messagePatch` simula tampering o ventanas
 *  degeneradas (los parchean ANTES de firmar salvo que se indique lo
 *  contrario firmando después con los valores por defecto). */
async function buildSignedChallengeV2(
  messagePatch: Record<string, unknown> = {}
): Promise<Phantom402ChallengeV2> {
  const wallet = new ethers.Wallet(SERVICE_KEY);
  const message = {
    resource: "POST /verify",
    payTo: PAY_TO,
    amount: "10000",
    asset: ASSET,
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp188-salt")),
    network: "eip155:8453",
    nonce: freshChallengeNonce(),
    validAfter: String(NOW - PHANTOM402_DRIFT_BUFFER_SECONDS),
    validBefore: String(NOW + 300),
    validUntil: String(NOW + 600),
    ...messagePatch,
  };
  const signature = await wallet.signTypedData(PHANTOM402_V2_DOMAIN, PHANTOM402_V2_TYPES, message);
  return {
    domain: { ...PHANTOM402_V2_DOMAIN },
    types: { Phantom402ChallengeV2: [...PHANTOM402_V2_TYPES.Phantom402ChallengeV2] },
    message,
    signature,
    signer: wallet.address,
  };
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof ChallengeVerifyError) return e.code;
    throw e;
  }
}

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

function envelope402(challenge: Phantom402ChallengeV2) {
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: ASSET,
        amount: "10000",
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
      },
    ],
    resource: { url: "https://api.idphantom.com/verify", description: "verify an agent payment receipt" },
    challenge,
  };
}

const receipt = { paymentIntentId: "pi_agp188", payer: new ethers.Wallet(PAYER_KEY).address, recipient: PAY_TO, token: ASSET, amount: "10000", platformFee: "0", maximumTotalAuthorized: "10000", nonce: "1", expiresAt: String(NOW + 300), signature: "0x" + "ab".repeat(65) };
const envStrict: NodeJS.ProcessEnv = { PHANTOM_402_STRICT: "true" };

describe("AGP-188: verificación de challenge v2", () => {
  it("challenge v2 bien formado → ok, version 2, challengeId y paymentWindow", async () => {
    const challenge = await buildSignedChallengeV2();
    const cache = createPhantom402NonceCache();
    const result = verifyPhantom402Challenge(challenge, REQUIREMENTS, {
      expectedSigner: EXPECTED_TEST_SIGNER,
      now: NOW,
      nonceCache: cache,
    });
    expect(result.version).toBe(2);
    expect(result.recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
    expect(result.challengeId).toBe(String(challenge.message.nonce).toLowerCase());
    expect(result.paymentWindow).toEqual({
      validAfter: String(NOW - PHANTOM402_DRIFT_BUFFER_SECONDS),
      validBefore: String(NOW + 300),
    });
    expect(result.warning).toBeUndefined();
    // El reto quedó consumido en la cache inyectada.
    expect(cache.isSeen(String(challenge.message.nonce), NOW)).toBe(true);
  });

  it("nonce reuse → challenge_nonce_reused (fail-closed, anti replay)", async () => {
    const challenge = await buildSignedChallengeV2();
    const cache = createPhantom402NonceCache();
    const opts = { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW, nonceCache: cache };
    expect(codeOf(() => verifyPhantom402Challenge(challenge, REQUIREMENTS, opts))).toBeNull();
    // Mismo reto presentado dos veces al mismo proceso: el segundo se rechaza.
    expect(codeOf(() => verifyPhantom402Challenge(challenge, REQUIREMENTS, opts))).toBe("challenge_nonce_reused");
  });

  it("un fallo de verificación NO marca el nonce (cache no envenenada)", async () => {
    const challenge = await buildSignedChallengeV2();
    const cache = createPhantom402NonceCache();
    const opts = { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW, nonceCache: cache };
    // Falla por requirements (amount distinto) DESPUÉS del chequeo de nonce.
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, { ...REQUIREMENTS, amount: "20000" }, opts)
      )
    ).toBe("challenge_payment_mismatch");
    // El mismo reto, ahora contra los requirements correctos, verifica ok.
    expect(codeOf(() => verifyPhantom402Challenge(challenge, REQUIREMENTS, opts))).toBeNull();
  });

  it("expiración por validUntil (términos caducados) → challenge_expired", async () => {
    const challenge = await buildSignedChallengeV2({ validUntil: String(NOW - 1) });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_expired");
  });

  it("expiración por validBefore sin margen anti drift → challenge_expired", async () => {
    // validBefore a 30s: con buffer de 60s no da tiempo a firmar y enviar.
    const challenge = await buildSignedChallengeV2({ validBefore: String(NOW + 30) });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_expired");
  });

  it("validAfter futuro → challenge_not_yet_valid", async () => {
    const challenge = await buildSignedChallengeV2({ validAfter: String(NOW + 120) });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_not_yet_valid");
  });

  it("validUntil a más de 1h → challenge_ttl_too_long (cota AGP-185 aplicada a v2)", async () => {
    const challenge = await buildSignedChallengeV2({ validUntil: String(NOW + MAX_CHALLENGE_TTL_SECONDS + 1) });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_ttl_too_long");
  });

  it("ventana degenerada: validAfter >= validBefore → challenge_malformed", async () => {
    const challenge = await buildSignedChallengeV2({
      validAfter: String(NOW + 300),
      validBefore: String(NOW + 300),
    });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_malformed");
  });

  it("términos que expiran antes de cerrar la ventana de pago → challenge_malformed", async () => {
    const challenge = await buildSignedChallengeV2({
      validBefore: String(NOW + 600),
      validUntil: String(NOW + 300),
    });
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_malformed");
  });

  it("tampering del nonce tras la firma → challenge_signature_invalid", async () => {
    const challenge = await buildSignedChallengeV2();
    const other = await buildSignedChallengeV2();
    challenge.message.nonce = other.message.nonce; // MITM intercambia nonces
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_signature_invalid");
  });

  it("challenge mezclado (types v2 + domain v1) → challenge_domain_mismatch, no se adivina", async () => {
    const challenge = await buildSignedChallengeV2();
    challenge.domain = { ...challenge.domain, version: "1" };
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_domain_mismatch");
  });

  it("types que no son v1 ni v2 → challenge_types_mismatch", async () => {
    const challenge = await buildSignedChallengeV2();
    challenge.types = { Phantom402Challenge: [{ name: "resource", type: "string" }] };
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge as never, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_types_mismatch");
  });

  it("nonce malformado → challenge_malformed (diagnóstico previo al recover)", async () => {
    const challenge = await buildSignedChallengeV2();
    challenge.message.nonce = "0x1234";
    expect(
      codeOf(() =>
        verifyPhantom402Challenge(challenge, REQUIREMENTS, {
          expectedSigner: EXPECTED_TEST_SIGNER,
          now: NOW,
          nonceCache: createPhantom402NonceCache(),
        })
      )
    ).toBe("challenge_malformed");
  });
});

describe("AGP-188: binding pago↔reto (derivePaymentNonce / assertPaymentBinding)", () => {
  it("el nonce del pago es determinista: keccak(challengeId, realm)", async () => {
    const challengeId = freshChallengeNonce();
    const a = derivePaymentNonce(challengeId);
    const b = derivePaymentNonce(challengeId.toUpperCase().replace("0X", "0x"));
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).toBe(b); // case-insensitive en la entrada
    const expected = ethers.solidityPackedKeccak256(
      ["bytes32", "string"],
      [challengeId, PHANTOM402_PAYMENT_REALM]
    );
    expect(a).toBe(expected);
  });

  it("distinto challengeId o distinto realm → distinto nonce de pago", async () => {
    const id1 = freshChallengeNonce();
    const id2 = freshChallengeNonce();
    expect(derivePaymentNonce(id1)).not.toBe(derivePaymentNonce(id2));
    expect(derivePaymentNonce(id1, "otro-realm")).not.toBe(derivePaymentNonce(id1));
  });

  it("challengeId inválido → challenge_malformed", () => {
    expect(() => derivePaymentNonce("0x1234")).toThrowError(ChallengeVerifyError);
    expect(() => derivePaymentNonce("0x1234")).toThrowError(/no es bytes32/);
  });

  it("assertPaymentBinding: pago de OTRO reto → challenge_binding_mismatch (fail-closed)", async () => {
    const retoA = freshChallengeNonce();
    const retoB = freshChallengeNonce();
    const authorizationPropio = { nonce: derivePaymentNonce(retoA) };
    expect(() => assertPaymentBinding(authorizationPropio, retoA)).not.toThrow();
    // El pago ejecutado para el reto A NO sirve para el reto B aunque el
    // monto y el receptor coincidan: el nonce no deriva del reto B.
    expect(() => assertPaymentBinding(authorizationPropio, retoB)).toThrowError(
      ChallengeVerifyError
    );
    try {
      assertPaymentBinding(authorizationPropio, retoB);
      expect.unreachable();
    } catch (e) {
      expect((e as ChallengeVerifyError).code).toBe("challenge_binding_mismatch");
    }
  });
});

describe("AGP-188: payVerifyReceipt con challenge v2", () => {
  it("paga con el nonce ligado al reto y la autorización dentro de la ventana firmada", async () => {
    const challenge = await buildSignedChallengeV2();
    const calls: RecordedCall[] = [];
    const payer = new ethers.Wallet(PAYER_KEY);
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (calls.length === 1) {
        return { ok: false, status: 402, body: envelope402(challenge) };
      }
      const headers = init?.headers as Record<string, string>;
      const decoded = JSON.parse(Buffer.from(headers["X-Payment"], "base64").toString("utf8"));
      const authorization = decoded.payload.authorization;
      // Binding: el nonce del EIP-3009 deriva del challengeId (patrón MPP).
      const expectedNonce = derivePaymentNonce(String(challenge.message.nonce));
      expect(authorization.nonce).toBe(expectedNonce);
      expect(() => assertPaymentBinding(authorization, String(challenge.message.nonce))).not.toThrow();
      // Ventana: dentro de [validAfter, validBefore] firmados en el reto.
      const winAfter = BigInt(String(challenge.message.validAfter));
      const winBefore = BigInt(String(challenge.message.validBefore));
      expect(BigInt(authorization.validAfter)).toBeGreaterThanOrEqual(winAfter);
      expect(BigInt(authorization.validAfter)).toBeLessThanOrEqual(BigInt(NOW));
      expect(BigInt(authorization.validBefore)).toBeLessThanOrEqual(winBefore);
      expect(BigInt(authorization.validBefore)).toBeGreaterThan(BigInt(NOW));
      // La firma EIP-3009 es válida y la firma la pone el pagador.
      const recovered = ethers.verifyTypedData(
        { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: ASSET },
        EIP3009_TYPES,
        authorization,
        decoded.payload.signature
      );
      expect(recovered.toLowerCase()).toBe(payer.address.toLowerCase());
      return { ok: true, status: 200, body: { verdict: "valid" } };
    });

    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: envStrict,
      nonceCache: createPhantom402NonceCache(),
    });
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("binding cruzado detectado: la autorización de un reto no verifica contra otro", async () => {
    const retoA = freshChallengeNonce();
    const retoB = freshChallengeNonce();
    // Simula un servidor que recibe el pago hecho para el reto A intentando
    // aplicarlo al reto B (mismo monto/payTo): el binding lo impide.
    const authorizationDelRetoA = { nonce: derivePaymentNonce(retoA) };
    expect(codeOf(() => assertPaymentBinding(authorizationDelRetoA, retoB))).toBe(
      "challenge_binding_mismatch"
    );
    expect(codeOf(() => assertPaymentBinding(authorizationDelRetoA, retoA))).toBeNull();
  });

  it("challenge v2 con validBefore sin margen → challenge_expired y UN SOLO fetch (nunca paga)", async () => {
    const challenge = await buildSignedChallengeV2({ validBefore: String(NOW + 30) });
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: envelope402(challenge) }));
    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: envStrict,
      nonceCache: createPhantom402NonceCache(),
    });
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("challenge_expired");
    expect(calls).toHaveLength(1);
  });

  it("dos pagos sobre el MISMO reto v2 → el segundo falla challenge_nonce_reused", async () => {
    const challenge = await buildSignedChallengeV2();
    const cache = createPhantom402NonceCache();
    const makeFetch = (calls: RecordedCall[]) =>
      fakeFetch(calls, (_url, _init) =>
        calls.length === 1
          ? { ok: false, status: 402, body: envelope402(challenge) }
          : { ok: true, status: 200, body: { verdict: "valid" } }
      );
    const first = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl: makeFetch([]),
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: envStrict,
      nonceCache: cache,
    });
    expect(first.ok).toBe(true);
    // El servidor (mal configurado o malicioso) re-sirve el mismo reto.
    const calls2: RecordedCall[] = [];
    const second = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl: makeFetch(calls2),
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: envStrict,
      nonceCache: cache,
    });
    expect(second.ok).toBe(false);
    expect(second.paid).toBe(false);
    const body = second.body as { error: { code: string } };
    expect(body.error.code).toBe("challenge_nonce_reused");
    expect(calls2).toHaveLength(1); // fail-closed: no se llegó a firmar.
  });
});

describe("AGP-188: compatibilidad hacia atrás (challenge v1 sin nonce)", () => {
  it("challenge v1 sigue verificando dentro del TTL, con advertencia de deprecación", async () => {
    const wallet = new ethers.Wallet(SERVICE_KEY);
    const { PHANTOM402_DOMAIN, PHANTOM402_TYPES } = await import("../src/verify402");
    const message = {
      resource: "POST /verify",
      payTo: PAY_TO,
      amount: "10000",
      asset: ASSET,
      expiresAt: String(NOW + 300),
      salt: ethers.keccak256(ethers.toUtf8Bytes("agp188-v1-salt")),
      network: "eip155:8453",
    };
    const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
    const challengeV1 = {
      domain: { ...PHANTOM402_DOMAIN },
      types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] },
      message,
      signature,
      signer: wallet.address,
    };
    const result = assertPhantom402Challenge(challengeV1, REQUIREMENTS, {
      strict: true,
      expectedSigner: EXPECTED_TEST_SIGNER,
      now: NOW,
      nonceCache: createPhantom402NonceCache(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.version).toBe(1);
      expect(result.warning).toMatch(/DEPRECADO/);
      expect(result.challengeId).toBeUndefined();
    }
  });

  it("payVerifyReceipt con challenge v1 paga con nonce aleatorio (sin binding) y warning de deprecación", async () => {
    const wallet = new ethers.Wallet(SERVICE_KEY);
    const { PHANTOM402_DOMAIN, PHANTOM402_TYPES } = await import("../src/verify402");
    const message = {
      resource: "POST /verify",
      payTo: PAY_TO,
      amount: "10000",
      asset: ASSET,
      expiresAt: String(NOW + 300),
      salt: ethers.keccak256(ethers.toUtf8Bytes("agp188-v1-flow-salt")),
      network: "eip155:8453",
    };
    const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
    const challengeV1 = {
      domain: { ...PHANTOM402_DOMAIN },
      types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] },
      message,
      signature,
      signer: wallet.address,
    };
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (calls.length === 1) {
        return { ok: false, status: 402, body: { ...envelope402(challengeV1 as never), challenge: challengeV1 } };
      }
      const headers = init?.headers as Record<string, string>;
      const decoded = JSON.parse(Buffer.from(headers["X-Payment"], "base64").toString("utf8"));
      // v1: nonce aleatorio de 32B, SIN binding (política documentada).
      expect(decoded.payload.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
      expect(decoded.payload.authorization.nonce).not.toBe(derivePaymentNonce(String(message.salt)));
      return { ok: true, status: 200, body: { verdict: "valid" } };
    });
    const result = await payVerifyReceipt({
      receipt,
      payerPrivateKey: PAYER_KEY,
      fetchImpl,
      now: NOW,
      expectedSigner: EXPECTED_TEST_SIGNER,
      env: envStrict,
      nonceCache: createPhantom402NonceCache(),
    });
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(result.warning).toMatch(/DEPRECADO/);
    expect(calls).toHaveLength(2);
  });
});
