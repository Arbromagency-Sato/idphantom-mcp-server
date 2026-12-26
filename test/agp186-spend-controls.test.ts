// AGP-186: spend controls del buyer ANTES de la firma (patrón x402Client).
// Cobertura (acceptance_criteria de la ficha):
//  - cap por defecto $1 por pago: un reto por encima se RECHAZA con
//    spend_limit_exceeded y el signer NUNCA se invoca (sin llamada
//    X-Payment al servidor).
//  - override explícito del integrador (options.spendControls o env) sube
//    el cap; maxAmountPerPayment: false lo desactiva (jamás por omisión).
//  - allowlist de payTo: dirección no aprobada → payto_not_allowed; con
//    allowlist vacía/omitida cualquier payTo se acepta (documentado).
//  - allowlist de activos: por defecto solo USDC Base (8453); otro activo o
//    otra red → asset_not_allowed.
//  - env: PHANTOM_MAX_PAYMENT_UNITS / PHANTOM_ALLOWED_PAY_TO /
//    PHANTOM_ALLOWED_ASSETS respetados; los overrides explícitos ganan.
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { payVerifyReceipt } from "../src/x402pay";
import { PHANTOM402_DOMAIN, PHANTOM402_TYPES, type Phantom402Challenge } from "../src/verify402";
import {
  DEFAULT_MAX_AMOUNT_PER_PAYMENT_UNITS,
  USDC_BASE_MAINNET,
  defaultSpendControls,
  evaluateSpendControls,
  resolveSpendControls,
} from "../src/spend-controls";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER_PAY_TO = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F";
const OTHER_ASSET = "0x4200000000000000000000000000000000000006"; // WETH Base (test fixture)
const NOW = 1_800_000_000;
const RECEIPT = { receipt_id: "0x" + "cd".repeat(32), service: "agp186-spend-test" };

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(calls: RecordedCall[], responder: (url: string, init?: RequestInit) => { ok: boolean; status: number; body: unknown }) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = responder(url, init);
    return { ok: r.ok, status: r.status, text: async () => JSON.stringify(r.body) };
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
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp186-spend-salt")),
    network: "eip155:8453",
    ...messagePatch,
  };
  const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
  return { domain: { ...PHANTOM402_DOMAIN }, types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] }, message, signature, signer: wallet.address };
}

/** Envelope 402 con accepts y challenge coherentes (mismo monto/payTo/activo). */
function envelope402(challenge: Phantom402Challenge, acceptsPatch: Record<string, unknown> = {}) {
  const amount = (challenge.message as { amount: string }).amount;
  const payTo = (challenge.message as { payTo: string }).payTo;
  const asset = (challenge.message as { asset: string }).asset;
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset,
        amount,
        payTo,
        maxTimeoutSeconds: 300,
        ...acceptsPatch,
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

/** Escenario estándar: 402 firmado → 200. Devuelve las llamadas registradas. */
function happyResponder(challenge: Phantom402Challenge, acceptsPatch: Record<string, unknown> = {}) {
  return (_url: string, init?: RequestInit) => {
    if (!hasPaymentHeader(init)) return { ok: false, status: 402, body: envelope402(challenge, acceptsPatch) };
    return { ok: true, status: 200, body: { verified: true } };
  };
}

describe("AGP-186: cap por pago (default $1)", () => {
  it("el cap default es $1.00 USDC (1_000_000 unidades)", () => {
    expect(DEFAULT_MAX_AMOUNT_PER_PAYMENT_UNITS).toBe(1_000_000n);
    expect(defaultSpendControls().maxAmountPerPayment).toBe(1_000_000n);
    expect(defaultSpendControls().allowedAssets[8453]).toContain(USDC_BASE_MAINNET);
  });

  it("reto por debajo del cap → se paga normalmente", async () => {
    const challenge = await buildSignedChallenge();
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)) }));
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("reto de $2 (2_000_000 unidades) → spend_limit_exceeded, SIN firma ni X-Payment", async () => {
    const challenge = await buildSignedChallenge({ amount: "2000000" });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)) }));
    expect(result.ok).toBe(false);
    expect(result.paid).toBe(false);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("spend_limit_exceeded");
    expect(body.error.message).toMatch(/excede el cap/);
    // Se rechaza ANTES de firmar: solo el fetch inicial del 402.
    expect(calls).toHaveLength(1);
    expect(hasPaymentHeader(calls[0].init)).toBe(false);
  });

  it("override explícito (2_500_000) → el reto de $2 se paga", async () => {
    const challenge = await buildSignedChallenge({ amount: "2000000" });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        spendControls: { maxAmountPerPayment: 2_500_000n },
      })
    );
    expect(result.ok).toBe(true);
    expect(result.paid).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("maxAmountPerPayment: false (override explícito) desactiva el cap", async () => {
    const challenge = await buildSignedChallenge({ amount: "999000000" }); // $999
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        spendControls: { maxAmountPerPayment: false },
      })
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("env PHANTOM_MAX_PAYMENT_UNITS ajusta el cap; el override explícito gana al env", async () => {
    const challenge = await buildSignedChallenge({ amount: "20000" }); // $0.02
    const calls: RecordedCall[] = [];
    const env = { PHANTOM_MAX_PAYMENT_UNITS: "15000" };
    const denied = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)), env }));
    expect((denied.body as { error: { code: string } }).error.code).toBe("spend_limit_exceeded");

    const calls2: RecordedCall[] = [];
    const allowed = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls2, happyResponder(challenge)),
        env,
        spendControls: { maxAmountPerPayment: 50_000 },
      })
    );
    expect(allowed.ok).toBe(true);

    // "false" por env desactiva el cap.
    const challengeBig = await buildSignedChallenge({ amount: "5000000" });
    const calls3: RecordedCall[] = [];
    const disabled = await payVerifyReceipt(
      payOptions({ fetchImpl: fakeFetch(calls3, happyResponder(challengeBig)), env: { PHANTOM_MAX_PAYMENT_UNITS: "false" } })
    );
    expect(disabled.ok).toBe(true);
  });
});

describe("AGP-186: allowlist de payTo (merchants aprobados)", () => {
  it("sin allowlist (default) cualquier payTo verificado se acepta", async () => {
    const challenge = await buildSignedChallenge({ payTo: OTHER_PAY_TO });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)) }));
    expect(result.ok).toBe(true);
  });

  it("payTo fuera de la allowlist → payto_not_allowed, sin firma", async () => {
    const challenge = await buildSignedChallenge({ payTo: OTHER_PAY_TO });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        spendControls: { allowedPayTo: [PAY_TO] },
      })
    );
    expect(result.ok).toBe(false);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("payto_not_allowed");
    expect(body.error.message).toMatch(/allowlist de merchants/);
    expect(calls).toHaveLength(1);
  });

  it("payTo dentro de la allowlist (case-insensitive) → se paga", async () => {
    const challenge = await buildSignedChallenge({ payTo: OTHER_PAY_TO });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        spendControls: { allowedPayTo: [PAY_TO, OTHER_PAY_TO.toLowerCase()] },
      })
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("env PHANTOM_ALLOWED_PAY_TO aplica la allowlist", async () => {
    const challenge = await buildSignedChallenge({ payTo: OTHER_PAY_TO });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        env: { PHANTOM_ALLOWED_PAY_TO: PAY_TO },
      })
    );
    expect((result.body as { error: { code: string } }).error.code).toBe("payto_not_allowed");
  });
});

describe("AGP-186: allowlist de activos por red", () => {
  it("activo distinto al USDC Base default → asset_not_allowed, sin firma", async () => {
    const challenge = await buildSignedChallenge({ asset: OTHER_ASSET });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)) }));
    expect(result.ok).toBe(false);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("asset_not_allowed");
    expect(calls).toHaveLength(1);
  });

  it("override de allowedAssets permite el activo alternativo", async () => {
    const challenge = await buildSignedChallenge({ asset: OTHER_ASSET });
    const calls: RecordedCall[] = [];
    const result = await payVerifyReceipt(
      payOptions({
        fetchImpl: fakeFetch(calls, happyResponder(challenge)),
        spendControls: { allowedAssets: { 8453: [ASSET, OTHER_ASSET] } },
      })
    );
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("env PHANTOM_ALLOWED_ASSETS con formato chainId:addr aplica la allowlist", async () => {
    const challenge = await buildSignedChallenge({ asset: OTHER_ASSET });
    const calls: RecordedCall[] = [];
    const env = { PHANTOM_ALLOWED_ASSETS: `8453:${OTHER_ASSET}` };
    const allowed = await payVerifyReceipt(payOptions({ fetchImpl: fakeFetch(calls, happyResponder(challenge)), env }));
    expect(allowed.ok).toBe(true);

    // Valor mal formado → se ignora (fail-safe al default USDC Base) y el
    // activo alternativo queda rechazado.
    const calls2: RecordedCall[] = [];
    const denied = await payVerifyReceipt(
      payOptions({ fetchImpl: fakeFetch(calls2, happyResponder(challenge)), env: { PHANTOM_ALLOWED_ASSETS: "no-valido" } })
    );
    expect((denied.body as { error: { code: string } }).error.code).toBe("asset_not_allowed");
  });

  it("network que no mapea a chainId válido → asset_not_allowed", () => {
    expect(() =>
      evaluateSpendControls(
        { network: "eip155:abc", asset: ASSET, amount: "10000", payTo: PAY_TO },
        defaultSpendControls()
      )
    ).toThrowError(/no mapea a un chainId/);
  });
});

describe("AGP-186: resolución de controles (precedencia)", () => {
  it("defaults ← env ← overrides explícitos", () => {
    const controls = resolveSpendControls(
      { PHANTOM_MAX_PAYMENT_UNITS: "5000", PHANTOM_ALLOWED_PAY_TO: OTHER_PAY_TO },
      { maxAmountPerPayment: 77_000 }
    );
    expect(controls.maxAmountPerPayment).toBe(77_000n); // override gana al env
    expect(controls.allowedPayTo).toEqual([OTHER_PAY_TO]); // env aplica
    expect(controls.allowedAssets[8453]).toContain(USDC_BASE_MAINNET); // default
  });
});
