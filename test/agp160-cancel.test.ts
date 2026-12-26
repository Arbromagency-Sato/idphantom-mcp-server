/**
 * AGP-160 — Tests directos de apps/mcp-server/src/cancel.ts (AGP-146).
 *
 * Frente débil detectado en la auditoría: el kill switch del agente
 * (cancelación de quotes y revocación de agent-wallet) no tenía test unitario
 * — agp146-* cubre las tools del server, no el cliente que firma localmente.
 * Estos tests usan un fetchImpl mock: validan el contrato de mensajes con la
 * API, la espejo-exactitud de la firma EIP-712 (mismo typehash y dominio que
 * apps/api/src/signer.ts) y la superficie de errores.
 */
import { describe, expect, it, vi } from "vitest";
import { ethers } from "ethers";
import {
  AGENT_WALLET_REVOCATION_TYPES,
  cancelQuote,
  PAYMENT_CANCELLATION_TYPES,
  revokeAgentWallet,
} from "../src/cancel";
import { phantomPayDomain } from "../src/register";

const ROUTER = "0x9999999999999999999999999999999999999999";
const INTENT_ID = "pi-agp160-demo";
const INTENT_ID_BYTES32 = ethers.keccak256(ethers.toUtf8Bytes(INTENT_ID));

type Call = { url: string; init?: RequestInit };

function mockFetch(routes: Record<string, unknown>) {
  const calls: Call[] = [];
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

describe("cancelQuote (AGP-146, AGP-160 directo)", () => {
  it("flujo completo: GET quote → firma EIP-712 espejo de la API → POST cancel", async () => {
    const payer = new ethers.Wallet("0x" + "7".repeat(64));
    const { fetchImpl, calls } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: {
        payment_intent_id: INTENT_ID,
        payer_wallet: payer.address,
      },
      [`/v1/quotes/${INTENT_ID}/cancel`]: { status: "expired", cancelled: true },
    });

    const result = await cancelQuote({
      apiUrl: "https://api.example.com/",
      fetchImpl: fetchImpl as never,
      quoteId: INTENT_ID,
      payerPrivateKey: payer.privateKey,
      routerAddress: ROUTER,
      chainId: 84532,
    });

    // 1) GET del quote, 2) POST del cancel.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`https://api.example.com/v1/quotes/${INTENT_ID}`);
    expect(calls[1].url).toBe(`https://api.example.com/v1/quotes/${INTENT_ID}/cancel`);
    expect(calls[1].init?.method).toBe("POST");
    const sent = JSON.parse(String(calls[1].init?.body)) as { payer_signature: string };

    // La firma enviada tiene que verificar contra el MENSAJE EXACTO que la API
    // reconstruye con intentToCancel (CANCEL_TYPES + domain PhantomPay/1).
    const recovered = ethers.verifyTypedData(
      phantomPayDomain(84532, ROUTER),
      PAYMENT_CANCELLATION_TYPES as Record<string, ethers.TypedDataField[]>,
      { paymentIntentId: INTENT_ID_BYTES32, payer: payer.address },
      sent.payer_signature
    );
    expect(recovered.toLowerCase()).toBe(payer.address.toLowerCase());

    expect(result.quote_id).toBe(INTENT_ID);
    expect(result.status_after).toBe("expired");
  });

  it("la clave del pagador que no coincide con el quote aborta ANTES de firmar", async () => {
    const stranger = new ethers.Wallet("0x" + "8".repeat(64));
    const legit = new ethers.Wallet("0x" + "9".repeat(64));
    const { fetchImpl, calls } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: {
        payment_intent_id: INTENT_ID,
        payer_wallet: legit.address,
      },
    });

    await expect(
      cancelQuote({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        quoteId: INTENT_ID,
        payerPrivateKey: stranger.privateKey,
        routerAddress: ROUTER,
      })
    ).rejects.toThrow(/does not match the quote payer/);
    expect(calls).toHaveLength(1); // solo el GET: nunca llegó al POST
  });

  it("sin payer_signature ni clave: error accionable que menciona la env var", async () => {
    const { fetchImpl } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: { payment_intent_id: INTENT_ID, payer_wallet: ethers.Wallet.createRandom().address },
    });
    await expect(
      cancelQuote({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        quoteId: INTENT_ID,
        routerAddress: ROUTER,
      })
    ).rejects.toThrow(/PHANTOM_PAYER_PRIVATE_KEY/);
  });

  it("router inválido → error antes de cualquier firma", async () => {
    const payer = new ethers.Wallet("0x" + "7".repeat(64));
    const { fetchImpl } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: { payment_intent_id: INTENT_ID, payer_wallet: payer.address },
    });
    await expect(
      cancelQuote({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        quoteId: INTENT_ID,
        payerPrivateKey: payer.privateKey,
        routerAddress: "not-an-address",
      })
    ).rejects.toThrow(/PHANTOM_ROUTER_ADDRESS/);
  });

  it("payer_signature precalculada se reenvía tal cual (modo remoto sin clave)", async () => {
    const signature = "0x" + "de".repeat(65);
    const { fetchImpl, calls } = mockFetch({
      [`/v1/quotes/${INTENT_ID}`]: { payment_intent_id: INTENT_ID, payer_wallet: ethers.Wallet.createRandom().address },
      [`/v1/quotes/${INTENT_ID}/cancel`]: { status: "expired" },
    });
    const result = await cancelQuote({
      apiUrl: "https://api.example.com",
      fetchImpl: fetchImpl as never,
      quoteId: INTENT_ID,
      payerSignature: signature,
      routerAddress: ROUTER, // requerido por el tipo aunque no se firme localmente
    });
    const sent = JSON.parse(String(calls[1].init?.body)) as { payer_signature: string };
    expect(sent.payer_signature).toBe(signature);
    expect(result.status_after).toBe("expired");
  });
});

describe("revokeAgentWallet (AGP-146, AGP-160 directo)", () => {
  it("firma AgentWalletRevocation con el dominio espejo y el nonce/expires correctos", async () => {
    const funder = new ethers.Wallet("0x" + "3".repeat(64));
    const { fetchImpl, calls } = mockFetch({
      "/v1/agent-wallet/revoke": { status: "revoked" },
    });

    const before = Math.floor(Date.now() / 1000);
    const result = await revokeAgentWallet({
      apiUrl: "https://api.example.com/",
      fetchImpl: fetchImpl as never,
      accountId: "acct-agp160",
      funderPrivateKey: funder.privateKey,
      routerAddress: ROUTER,
      chainId: 84532,
      nonce: 42n,
      expiresInMinutes: 5,
    });
    const after = Math.floor(Date.now() / 1000);

    expect(result.status_after).toBe("revoked");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/v1/agent-wallet/revoke");
    const sent = JSON.parse(String(calls[0].init?.body)) as {
      account_id: string; funder_wallet: string; nonce: string;
      expires_at: string; signature: string;
    };
    expect(sent.account_id).toBe("acct-agp160");
    expect(sent.funder_wallet.toLowerCase()).toBe(funder.address.toLowerCase());
    expect(sent.nonce).toBe("42");

    const expiresSec = Math.floor(new Date(sent.expires_at).getTime() / 1000);
    expect(expiresSec).toBeGreaterThanOrEqual(before + 5 * 60);
    expect(expiresSec).toBeLessThanOrEqual(after + 5 * 60 + 1);

    const recovered = ethers.verifyTypedData(
      phantomPayDomain(84532, ROUTER),
      AGENT_WALLET_REVOCATION_TYPES as Record<string, ethers.TypedDataField[]>,
      { accountId: "acct-agp160", funder: funder.address, nonce: "42", expiresAt: expiresSec },
      sent.signature
    );
    expect(recovered.toLowerCase()).toBe(funder.address.toLowerCase());
  });

  it("expires_in_minutes fuera de [1,60] se rechaza antes de tocar la red", async () => {
    const funder = new ethers.Wallet("0x" + "3".repeat(64));
    const { fetchImpl, calls } = mockFetch({ "/v1/agent-wallet/revoke": { status: "revoked" } });
    await expect(
      revokeAgentWallet({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        accountId: "acct-agp160",
        funderPrivateKey: funder.privateKey,
        routerAddress: ROUTER,
        expiresInMinutes: 0,
      })
    ).rejects.toThrow(/expires_in_minutes/);
    await expect(
      revokeAgentWallet({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        accountId: "acct-agp160",
        funderPrivateKey: funder.privateKey,
        routerAddress: ROUTER,
        expiresInMinutes: 61,
      })
    ).rejects.toThrow(/expires_in_minutes/);
    expect(calls).toHaveLength(0);
  });

  it("signature precalculada sin funder_wallet → error accionable", async () => {
    const { fetchImpl } = mockFetch({ "/v1/agent-wallet/revoke": { status: "revoked" } });
    await expect(
      revokeAgentWallet({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        accountId: "acct-agp160",
        signature: "0x" + "de".repeat(65),
        routerAddress: ROUTER,
      })
    ).rejects.toThrow(/funder_wallet is required/);
  });

  it("accountId vacío se rechaza", async () => {
    const { fetchImpl } = mockFetch({});
    await expect(
      revokeAgentWallet({
        apiUrl: "https://api.example.com",
        fetchImpl: fetchImpl as never,
        accountId: "",
        signature: "0x" + "de".repeat(65),
        funderWallet: "0x" + "aa".repeat(20),
        routerAddress: ROUTER,
      })
    ).rejects.toThrow(/account_id is required/);
  });
});
