/**
 * AGP-171 H-4 — Regresión: routerAddress opcional con firma precalculada y
 * rechazo del conflicto funder_wallet vs funder_private_key.
 *
 * Antes: `routerAddress` era requerido en el TIPO aunque solo se usaba en la
 * rama de firma local — con payer_signature precalculada se exigía un valor
 * sin efecto (lo sufrió el propio test AGP-160). Además, en revokeAgentWallet
 * si se pasaban AMBOS `funderWallet` y `funderPrivateKey` y diferían, la
 * clave ganaba en silencio (cancel.ts:179-186 pre-fix).
 */
import { describe, expect, it, vi } from "vitest";
import { ethers } from "ethers";
import { cancelQuote, revokeAgentWallet } from "../src/cancel";

const INTENT_ID = "pi-agp171-h4";

function mockFetch(routes: Record<string, unknown>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    const body = key ? routes[key] : { error: "not_found" };
    return {
      ok: Boolean(key),
      status: key ? 200 : 404,
      statusText: key ? "OK" : "Not Found",
      text: async () => JSON.stringify(body),
    };
  });
  return { fetchImpl, calls };
}

describe("AGP-171 H-4: routerAddress opcional con firma precalculada", () => {
  it("cancelQuote con payer_signature SIN routerAddress funciona (modo remoto)", async () => {
    const signature = "0x" + "ab".repeat(65);
    const { fetchImpl, calls } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: {
        payment_intent_id: INTENT_ID,
        payer_wallet: ethers.Wallet.createRandom().address,
      },
      [`/v1/quotes/${INTENT_ID}/cancel`]: { status: "expired" },
    });
    const result = await cancelQuote({
      apiUrl: "https://api.example.com",
      fetchImpl: fetchImpl as never,
      quoteId: INTENT_ID,
      payerSignature: signature,
      // sin routerAddress: ya no es requerido cuando no se firma localmente
    });
    const sent = JSON.parse(String(calls[1].init?.body)) as { payer_signature: string };
    expect(sent.payer_signature).toBe(signature);
    expect(result.status_after).toBe("expired");
  });

  it("revokeAgentWallet con signature + funderWallet SIN routerAddress funciona", async () => {
    const funder = ethers.Wallet.createRandom();
    const { fetchImpl, calls } = mockFetch({ "/v1/agent-wallet/revoke": { status: "revoked" } });
    const result = await revokeAgentWallet({
      apiUrl: "https://api.example.com",
      fetchImpl: fetchImpl as never,
      accountId: "acct-agp171",
      signature: "0x" + "cd".repeat(65),
      funderWallet: funder.address,
      // sin routerAddress ni funderPrivateKey: modo remoto puro
    });
    expect(result.status_after).toBe("revoked");
    const sent = JSON.parse(String(calls[0].init?.body)) as { funder_wallet: string };
    expect(sent.funder_wallet.toLowerCase()).toBe(funder.address.toLowerCase());
  });

  it("la rama de firma local SIGUE exigiendo routerAddress (documentado, no opcional de verdad)", async () => {
    const payer = ethers.Wallet.createRandom();
    const { fetchImpl } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: { payment_intent_id: INTENT_ID, payer_wallet: payer.address },
    });
    await expect(
      cancelQuote({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        quoteId: INTENT_ID,
        payerPrivateKey: payer.privateKey,
        // routerAddress omitido en rama de firma local → error accionable
      })
    ).rejects.toThrow(/PHANTOM_ROUTER_ADDRESS/);
  });
});

describe("AGP-171 H-4: funder_wallet vs funderPrivateKey ya no compiten en silencio", () => {
  it("ambos y difieren → error que exige una sola fuente de verdad", async () => {
    const keyFunder = ethers.Wallet.createRandom();
    const otherFunder = ethers.Wallet.createRandom();
    const { fetchImpl, calls } = mockFetch({ "/v1/agent-wallet/revoke": { status: "revoked" } });
    await expect(
      revokeAgentWallet({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        accountId: "acct-agp171",
        signature: "0x" + "cd".repeat(65),
        funderWallet: otherFunder.address,
        funderPrivateKey: keyFunder.privateKey,
      })
    ).rejects.toThrow(/does not match the address derived from PHANTOM_FUNDER_PRIVATE_KEY/);
    expect(calls).toHaveLength(0); // aborta antes de tocar la red
  });

  it("ambos y coinciden → OK (la clave deriva la misma dirección)", async () => {
    const funder = ethers.Wallet.createRandom();
    const { fetchImpl, calls } = mockFetch({ "/v1/agent-wallet/revoke": { status: "revoked" } });
    const result = await revokeAgentWallet({
      apiUrl: "https://api.example.com",
      fetchImpl: fetchImpl as never,
      accountId: "acct-agp171",
      signature: "0x" + "cd".repeat(65),
      funderWallet: funder.address,
      funderPrivateKey: funder.privateKey,
    });
    expect(result.status_after).toBe("revoked");
    expect(calls).toHaveLength(1);
  });
});
