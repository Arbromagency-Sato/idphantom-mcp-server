// AGP-186: idempotencia persistente anti-doble-pago del buyer (cliente MCP).
// Cobertura (acceptance_criteria de la ficha):
//  - doble intento con outcome desconocido (timeout en el envío del
//    X-Payment) → el retry NO re-firma ni re-envía: devuelve
//    payment_outcome_unknown y el fetch no se invoca siquiera.
//  - la protección sobrevive a una nueva instancia del store sobre el mismo
//    archivo (persistencia real en disco).
//  - 5xx tras el X-Payment = outcome desconocido → mismo bloqueo.
//  - 4xx tras el X-Payment = rechazo definitivo → retry permitido con
//    firma NUEVA (nonce distinto) y flujo completo.
//  - pago confirmado → replay idempotente (replayed: true, mismo body, sin
//    fetch, sin firma, sin segundo cargo).
//  - TTL: tras expirar el intento, el retry vuelve a pagar de cero.
import { describe, expect, it, vi } from "vitest";
import { ethers } from "ethers";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FilePaymentStore,
  MemoryPaymentStore,
  computePaymentIntentKey,
  PAYMENT_INTENT_MAX_ENTRIES,
} from "../src/payment-store";
import { HttpTimeoutError } from "../src/http";
import { payVerifyReceipt } from "../src/x402pay";
import { PHANTOM402_DOMAIN, PHANTOM402_TYPES, type Phantom402Challenge } from "../src/verify402";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NOW = 1_800_000_000;
const RECEIPT = { receipt_id: "0x" + "ab".repeat(32), service: "agp186-test" };

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

/** fake fetch: el respondedor decide por llamada; si LANZA, la promesa se
 *  rechaza (simula timeout/error de red en fetchWithTimeout). */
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
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp186-test-salt")),
    network: "eip155:8453",
    ...messagePatch,
  };
  const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
  return { domain: { ...PHANTOM402_DOMAIN }, types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] }, message, signature, signer: wallet.address };
}

function envelope402(challenge: Phantom402Challenge) {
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
    error: "X-Payment requerido",
    challenge,
  };
}

function hasPaymentHeader(init?: RequestInit): boolean {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers["X-Payment"] !== undefined;
}

function decodeNonce(init?: RequestInit): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const payload = JSON.parse(Buffer.from(headers["X-Payment"], "base64").toString("utf8")) as {
    payload: { authorization: { nonce: string } };
  };
  return payload.payload.authorization.nonce;
}

function payOptions(overrides: Record<string, unknown> = {}) {
  return {
    verifierUrl: "https://verifier.test",
    receipt: RECEIPT,
    payerPrivateKey: PAYER_KEY,
    expectedSigner: EXPECTED_TEST_SIGNER,
    now: NOW,
    ...overrides,
  };
}

describe("AGP-186: doble intento con outcome desconocido", () => {
  it("timeout en el X-Payment: el retry NO re-firma ni re-envía (payment_outcome_unknown, 0 fetch nuevos)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) {
        return { ok: false, status: 402, body: envelope402(challenge) };
      }
      // El envío del pago se muere a mitad: outcome desconocido.
      throw new HttpTimeoutError("https://verifier.test/verify", 15_000);
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, httpTimeoutMs: 15_000 }));
    expect(first.ok).toBe(false);
    expect(calls).toHaveLength(2); // intento inicial 402 + intento de pago

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, httpTimeoutMs: 15_000 }));
    expect(second.ok).toBe(false);
    expect(second.paid).toBe(false);
    const body = second.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("payment_outcome_unknown");
    expect(body.error.message).toMatch(/NO se vuelve a firmar/i);
    // Clave del acceptance criterion: no hay SEGUNDA firma ni segundo envío.
    expect(calls).toHaveLength(2);
  });

  it("la protección sobrevive a una nueva instancia del store (persistencia en disco)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agp186-"));
    const filePath = join(dir, "payments.json");
    try {
      const challenge = await buildSignedChallenge();
      const calls: RecordedCall[] = [];
      const fetchImpl = fakeFetch(calls, (_url, init) => {
        if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
        throw new HttpTimeoutError("https://verifier.test/verify", 15_000);
      });

      const storeA = new FilePaymentStore(filePath);
      const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: storeA, httpTimeoutMs: 15_000 }));
      expect(first.ok).toBe(false);

      // Nuevo proceso / reinicio del MCP: store recargado desde el mismo archivo.
      const storeB = new FilePaymentStore(filePath);
      const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: storeB, httpTimeoutMs: 15_000 }));
      const body = second.body as { error: { code: string } };
      expect(body.error.code).toBe("payment_outcome_unknown");
      expect(calls).toHaveLength(2); // jamás un tercer fetch

      // El archivo no guarda secretos: ni la clave privada del pagador ni
      // su dirección derivada aparecen (L-2 AEGIS: se verifica el hex real,
      // no un regex de literales).
      const persisted = JSON.parse(readFileSync(filePath, "utf8")) as {
        intents: Record<string, { status: string; nonce?: string; result?: unknown }>;
      };
      const records = Object.values(persisted.intents);
      expect(records).toHaveLength(1);
      expect(records[0].status).toBe("pending");
      const persistedRaw = JSON.stringify(persisted);
      expect(persistedRaw).not.toContain(PAYER_KEY.slice(2));
      expect(persistedRaw).not.toContain(new ethers.Wallet(PAYER_KEY).address.toLowerCase().slice(2));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("5xx tras el X-Payment = outcome desconocido → retry bloqueado sin re-firmar", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: false, status: 503, body: { error: "facilitator unavailable" } };
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    const firstBody = first.body as { error: { code: string } };
    expect(firstBody.error.code).toBe("http_503");

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    const secondBody = second.body as { error: { code: string } };
    expect(secondBody.error.code).toBe("payment_outcome_unknown");
    expect(calls).toHaveLength(2);
  });

  it("4xx tras el X-Payment = rechazo definitivo → retry permitido con firma NUEVA (nonce distinto)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let attempts = 0;
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 400, body: { error: { code: "bad_receipt", message: "receipt inválido" } } };
      return { ok: true, status: 200, body: { verified: true } };
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(false);
    const firstNonce = decodeNonce(calls[1].init);

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
    expect(second.replayed).toBeFalsy();
    // Flujo completo de nuevo: 402 + X-Payment con nonce distinto.
    expect(calls).toHaveLength(4);
    expect(decodeNonce(calls[3].init)).not.toBe(firstNonce);

    // Y ahora el resultado confirmado es replayable sin ningún fetch más.
    const third = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(third.replayed).toBe(true);
    expect(third.paid).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("pago confirmado → replay idempotente (mismo body, replayed: true, sin fetch)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: true, status: 200, body: { verified: true, receipt_id: "0xabc" } };
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(true);
    expect(first.replayed).toBeFalsy();

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.replayed).toBe(true);
    expect(second.body).toEqual(first.body);
    expect(second.payer).toBe(first.payer);
    expect(calls).toHaveLength(2);
  });

  it("TTL: tras expirar el intento pendiente, el retry vuelve a pagar de cero", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let clock = NOW;
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: true, status: 200, body: { verified: true } };
    });
    const store = new MemoryPaymentStore({ ttlSeconds: 60, now: () => clock });

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, now: clock }));
    expect(first.ok).toBe(true);

    clock = NOW + 120; // pasado el TTL de 60 s
    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, now: clock }));
    expect(second.ok).toBe(true);
    expect(second.replayed).toBeFalsy(); // intento fresco, no replay
    expect(calls).toHaveLength(4);
  });

  it("store en disco corrupto → fail-closed (lanza, no paga sin protección)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agp186-"));
    const filePath = join(dir, "payments.json");
    try {
      // Escribimos un JSON inválido como si el proceso muriera a mitad.
      rmSync(filePath, { force: true });
      const { writeFileSync } = require("node:fs") as typeof import("node:fs");
      writeFileSync(filePath, '{"version": 1, "intents": { "broken": ');
      expect(() => new FilePaymentStore(filePath)).toThrowError(/payment_store_corrupt/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AGP-186: límites del storage acotado", () => {
  it("expulsa las entradas más antiguas al superar el máximo", () => {
    let clock = NOW;
    const store = new MemoryPaymentStore({ maxEntries: 3, now: () => clock });
    for (let i = 0; i < 5; i++) {
      clock = NOW + i;
      store.put({ key: `k${i}`, status: "failed", createdAt: clock, updatedAt: clock });
    }
    expect(store.get("k0")).toBeUndefined();
    expect(store.get("k1")).toBeUndefined();
    expect(store.get("k4")).toBeDefined();
  });

  it("computePaymentIntentKey: mismo payload → misma key; cualquier cambio → key distinta", () => {
    const base = { payer: "0xAbC", method: "POST", url: "https://x.test/verify", receipt: RECEIPT, requirements: { network: "eip155:8453", asset: ASSET, amount: "10000", payTo: PAY_TO } };
    const same = computePaymentIntentKey(base);
    expect(computePaymentIntentKey({ ...base, receipt: { ...RECEIPT } })).toBe(same);
    expect(computePaymentIntentKey({ ...base, requirements: { ...base.requirements, amount: "20000" } })).not.toBe(same);
    expect(computePaymentIntentKey({ ...base, requirements: { ...base.requirements, payTo: "0x0000000000000000000000000000000000000001" } })).not.toBe(same);
    expect(computePaymentIntentKey({ ...base, receipt: { receipt_id: "otro" } })).not.toBe(same);
    expect(computePaymentIntentKey({ ...base, payer: "0xdef" })).not.toBe(same);
    expect(PAYMENT_INTENT_MAX_ENTRIES).toBeGreaterThan(0);
  });
});

describe("AGP-186 (AEGIS M-1): carrera TOCTOU entre chequeo de scope y claim", () => {
  it("dos invocaciones concurrentes del mismo receipt → exactamente 1 firma y 1 envío", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: true, status: 200, body: { verified: true } };
    });
    const store = new MemoryPaymentStore();

    const [first, second] = await Promise.all([
      payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store })),
      payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store })),
    ]);

    const results = [first, second];
    const winners = results.filter((r) => r.ok && r.paid);
    const losers = results.filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const loserBody = losers[0].body as { error: { code: string; message: string } };
    expect(loserBody.error.code).toBe("payment_outcome_unknown");
    expect(loserBody.error.message).toMatch(/EN CURSO/);

    // Exactamente UN envío con X-Payment en todo el proceso: la perdedora
    // no llegó a firmar ni a enviar nada (el claim es síncrono: no hay
    // ventana entre comprobar y reclamar).
    const paymentCalls = calls.filter((c) => hasPaymentHeader(c.init));
    expect(paymentCalls).toHaveLength(1);
    expect(calls).toHaveLength(2); // 1 lectura del 402 + 1 envío con pago
  });

  it("el claim se libera en los returns tempranos: reto malformado no bloquea el scope de por vida", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, () => ({ ok: false, status: 402, body: { x402Version: 2, accepts: [] } }));
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect((first.body as { error: { code: string } }).error.code).toBe("challenge_malformed");

    // El claim del intento anterior quedó liberado: un intento válido fluye.
    const challenge = await buildSignedChallenge();
    const fetchImpl2 = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: true, status: 200, body: { verified: true } };
    });
    const second = await payVerifyReceipt(payOptions({ fetchImpl: fetchImpl2, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
  });
});

describe("AGP-186 (AEGIS L-1): intento pending huérfano si la firma falla", () => {
  it("signTypedData rechaza tras el put(pending) → el registro provisional se elimina y el retry funciona de cero", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      return { ok: true, status: 200, body: { verified: true } };
    });
    const store = new MemoryPaymentStore();

    // La firma del PAGADOR falla una sola vez (el challenge ya está construido).
    const spy = vi
      .spyOn(ethers.Wallet.prototype, "signTypedData")
      .mockRejectedValueOnce(new Error("signer hardware locked"));
    try {
      await expect(payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }))).rejects.toThrow(
        /signer hardware locked/
      );
    } finally {
      spy.mockRestore();
    }

    // Si el provisional 'pending' no se hubiera eliminado, este retry
    // devolvería payment_outcome_unknown durante 24 h (engañoso: nada se
    // envió). Debe pagar de cero.
    const retry = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(retry.ok).toBe(true);
    expect(retry.paid).toBe(true);
    expect(calls).toHaveLength(3); // 402 del intento fallido (sin envío) + 402 y envío del retry
    const paymentCalls = calls.filter((c) => hasPaymentHeader(c.init));
    expect(paymentCalls).toHaveLength(1);
  });
});
