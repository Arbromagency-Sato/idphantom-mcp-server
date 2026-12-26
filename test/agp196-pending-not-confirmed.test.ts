// AGP-196 (H-187-A, cross-diff AGP-186↔AGP-187): el buyer NO debe tratar un
// HTTP 200 con estado no-terminal (payment.settled === "pending" /
// receiptInputVerdict.withheld) como "pagado". Cobertura:
//  (a) 200 settled "pending" → NO confirmed en el store, NO paid:true; el
//      retry REENVÍA el MISMO X-Payment (mismo header, mismo nonce) y solo
//      cuando el server responde settled === true con receipt → confirmed +
//      paid:true (y desde entonces replay idempotente).
//  (b) 200 settled === true con receipt → paid:true directo (una sola pasada).
//  (b2) 200 settled === true SIN receipt → NO pagado: queda 'pending'
//      reenviable (un retry de cero podría cobrar dos veces un cobro real).
//  (b3) 200 settled === false → rechazo terminal: 'failed' y retry de cero
//      con firma nueva (igual que un 4xx).
//  (c) regresión AGP-186 intacta: timeout → payment_outcome_unknown sin
//      reenvío; 4xx → failed con retry de cero y nonce nuevo.
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FilePaymentStore,
  MemoryPaymentStore,
  computePaymentScopeKey,
} from "../src/payment-store";
import { HttpTimeoutError } from "../src/http";
import { payVerifyReceipt } from "../src/x402pay";
import { PHANTOM402_DOMAIN, PHANTOM402_TYPES, type Phantom402Challenge } from "../src/verify402";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;
const PAYER_ADDR = new ethers.Wallet(PAYER_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NOW = 1_800_000_000;
const RECEIPT = { receipt_id: "0x" + "cd".repeat(32), service: "agp196-test" };

/** Body 200 NO TERMINAL tal como lo sirve apps/receipt-verify (AGP-187):
 *  settlement en vuelo; el cliente debe reintentar con el MISMO X-Payment. */
const PENDING_BODY = {
  payment: {
    payer: PAYER_ADDR,
    settled: "pending" as const,
    transaction: "0x" + "ee".repeat(32),
    settlementPending: {
      error: "settlement_pending",
      transaction: "0x" + "ee".repeat(32),
      retryable: true as const,
    },
  },
  receipt: null,
  receiptInputVerdict: { withheld: true as const, reason: "settlement_pending" },
};

/** Body 200 CONFIRMADO: settled true y receipt presente. */
const CONFIRMED_BODY = {
  payment: {
    payer: PAYER_ADDR,
    settled: true as const,
    transaction: "0x" + "11".repeat(32),
  },
  receipt: { receipt_id: "0x" + "22".repeat(32), signature: "0xsig" },
  receiptInputVerdict: { valid: true as const },
};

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
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp196-test-salt")),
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

function paymentHeader(init?: RequestInit): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers["X-Payment"];
}

function decodeNonce(init?: RequestInit): string {
  const payload = JSON.parse(Buffer.from(paymentHeader(init), "base64").toString("utf8")) as {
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

/** Responder estándar: sin header de pago → 402; con header → lo que diga
 *  onPayment (secuencial por cada envío con X-Payment). */
function responderWith(challenge: Phantom402Challenge, onPayment: () => { ok: boolean; status: number; body: unknown }) {
  return (_url: string, init?: RequestInit) => {
    if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
    return onPayment();
  };
}

describe("AGP-196 (H-187-A): 200 con settled 'pending' NO es 'pagado'", () => {
  it("(a) 200 pending → no confirmed; el retry REENVÍA el MISMO X-Payment y reconcilia; segundo 200 settled true → confirmed + paid:true", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let paymentCalls = 0;
    const fetchImpl = fakeFetch(calls, responderWith(challenge, () => {
      paymentCalls += 1;
      return paymentCalls === 1
        ? { ok: true, status: 200, body: PENDING_BODY }
        : { ok: true, status: 200, body: CONFIRMED_BODY };
    }));
    const store = new MemoryPaymentStore();

    // Primer intento: el server responde 200 NO TERMINAL.
    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(false); // NO se reporta "verificado"
    expect(first.paid).toBe(false);
    expect(first.settled).toBe("pending"); // flag explícito para el caller
    expect(calls).toHaveLength(2); // 402 + envío del pago
    // El body del server viaja tal cual (detalle de settlementPending).
    expect((first.body as typeof PENDING_BODY).payment.settled).toBe("pending");
    expect((first.body as typeof PENDING_BODY).receiptInputVerdict.withheld).toBe(true);

    // El intento quedó 'pending' (NO confirmed) y marcado como reenviable,
    // con el header firmado persistido.
    const scopeKey = computePaymentScopeKey({
      payer: PAYER_ADDR,
      method: "POST",
      url: "https://verifier.test/verify",
      receipt: RECEIPT,
    });
    const scopedAfterFirst = store.getByScope(scopeKey);
    expect(scopedAfterFirst?.status).toBe("pending");
    expect(scopedAfterFirst?.awaitingSettlement).toBe(true);
    expect(typeof scopedAfterFirst?.xPaymentHeader).toBe("string");

    // Retry: reenvía EXACTAMENTE el MISMO X-Payment (mismo header, mismo
    // nonce) — reconcilia con la tx en vuelo; NO re-firma de cero.
    const firstHeader = paymentHeader(calls[1].init);
    const firstNonce = decodeNonce(calls[1].init);
    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
    expect(second.settled).toBeUndefined();
    expect(second.replayed).toBeFalsy();
    expect(calls).toHaveLength(3); // 1 fetch nuevo: el reenvío (sin 402, sin firma nueva)
    expect(paymentHeader(calls[2].init)).toBe(firstHeader); // MISMO X-Payment
    expect(decodeNonce(calls[2].init)).toBe(firstNonce); // MISMO nonce

    // Confirmado: a partir de aquí el resultado es replayable sin fetch.
    const third = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(third.replayed).toBe(true);
    expect(third.paid).toBe(true);
    expect(third.body).toEqual(second.body);
    expect(calls).toHaveLength(3);
  });

  it("(a2) el resume sobrevive a una nueva instancia del store (FilePaymentStore): mismo X-Payment tras reinicio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agp196-"));
    const filePath = join(dir, "payments.json");
    try {
      const challenge = await buildSignedChallenge();
      const calls: RecordedCall[] = [];
      let paymentCalls = 0;
      const fetchImpl = fakeFetch(calls, responderWith(challenge, () => {
        paymentCalls += 1;
        return paymentCalls === 1
          ? { ok: true, status: 200, body: PENDING_BODY }
          : { ok: true, status: 200, body: CONFIRMED_BODY };
      }));

      const storeA = new FilePaymentStore(filePath);
      const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: storeA }));
      expect(first.settled).toBe("pending");
      expect(first.paid).toBe(false);

      // Reinicio del proceso: store recargado desde disco.
      const storeB = new FilePaymentStore(filePath);
      const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: storeB }));
      expect(second.ok).toBe(true);
      expect(second.paid).toBe(true);
      expect(calls).toHaveLength(3);
      expect(paymentHeader(calls[2].init)).toBe(paymentHeader(calls[1].init));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(b) 200 settled === true con receipt → paid:true directo (una sola pasada)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, responderWith(challenge, () => ({ ok: true, status: 200, body: CONFIRMED_BODY })));
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(true);
    expect(first.paid).toBe(true);
    expect(first.settled).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("(b2) 200 settled === true SIN receipt → NO pagado: queda 'pending' reenviable (un retry de cero podría cobrar dos veces)", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let paymentCalls = 0;
    const fetchImpl = fakeFetch(calls, responderWith(challenge, () => {
      paymentCalls += 1;
      return paymentCalls === 1
        ? { ok: true, status: 200, body: { payment: { payer: PAYER_ADDR, settled: true }, receipt: null } }
        : { ok: true, status: 200, body: CONFIRMED_BODY };
    }));
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(false);
    expect(first.paid).toBe(false);
    expect(first.settled).toBe("pending");

    // El resume reenvía el MISMO pago (nunca una firma nueva sobre un cobro
    // que pudo ocurrir): ahora el server entrega receipt y confirma.
    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
    expect(calls).toHaveLength(3);
    expect(decodeNonce(calls[2].init)).toBe(decodeNonce(calls[1].init));
  });

  it("(b3) 200 settled === false → rechazo terminal: 'failed' y retry de cero con firma nueva", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let paymentCalls = 0;
    const fetchImpl = fakeFetch(calls, responderWith(challenge, () => {
      paymentCalls += 1;
      return paymentCalls === 1
        ? { ok: true, status: 200, body: { payment: { payer: PAYER_ADDR, settled: false, settlementError: "settlement_reverted" }, receipt: null } }
        : { ok: true, status: 200, body: { verified: true } };
    }));
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(false);
    expect(first.paid).toBe(false);
    expect(first.settled).toBeUndefined(); // rechazo terminal, no "pending"

    // failed → el retry paga de cero: 402 de nuevo, firma NUEVA (nonce nuevo).
    const firstNonce = decodeNonce(calls[1].init);
    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
    expect(calls).toHaveLength(4);
    expect(decodeNonce(calls[3].init)).not.toBe(firstNonce);
  });

  it("(c) regresión AGP-186: timeout tras el X-Payment → payment_outcome_unknown SIN reenvío", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      throw new HttpTimeoutError("https://verifier.test/verify", 15_000);
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, httpTimeoutMs: 15_000 }));
    expect(first.ok).toBe(false);
    expect(first.paid).toBe(false);
    expect(first.settled).toBeUndefined();
    expect(calls).toHaveLength(2);

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store, httpTimeoutMs: 15_000 }));
    expect(second.ok).toBe(false);
    expect(second.paid).toBe(false);
    const body = second.body as { error: { code: string } };
    expect(body.error.code).toBe("payment_outcome_unknown");
    expect(calls).toHaveLength(2); // jamás un tercer fetch: sin marca no-terminal NO se reenvía
  });

  it("(c2) regresión AGP-186: 4xx tras el X-Payment → failed y retry de cero con nonce nuevo", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    let paymentCalls = 0;
    const fetchImpl = fakeFetch(calls, (_url, init) => {
      if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge) };
      paymentCalls += 1;
      return paymentCalls === 1
        ? { ok: false, status: 400, body: { error: { code: "bad_receipt", message: "receipt inválido" } } }
        : { ok: true, status: 200, body: { verified: true } };
    });
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(false);
    const firstNonce = decodeNonce(calls[1].init);

    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.ok).toBe(true);
    expect(second.paid).toBe(true);
    expect(calls).toHaveLength(4);
    expect(decodeNonce(calls[3].init)).not.toBe(firstNonce);
  });

  it("(c3) body 200 SIN sección payment (legacy AGP-162) → confirmado como antes", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const fetchImpl = fakeFetch(calls, responderWith(challenge, () => ({ ok: true, status: 200, body: { verified: true } })));
    const store = new MemoryPaymentStore();

    const first = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(first.ok).toBe(true);
    expect(first.paid).toBe(true);

    // Y sigue siendo replayable (regresión de la semántica confirmed).
    const second = await payVerifyReceipt(payOptions({ fetchImpl, paymentStore: store }));
    expect(second.replayed).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

