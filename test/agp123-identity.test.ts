import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { IDENTITY_BINDING_TYPES, identityDomain } from "../src/identity";
import { createMcpHandler } from "../src/server";
import { resolveCliConfig } from "../src/config";

// Hardhat account #0 — clave de test conocida, sin valor real.
const IDENTITY_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const IDENTITY_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const ATTESTATION = "0x1111111111111111111111111111111111111111";
const CHAIN_ID = 84532;

describe("AGP-123 phantom_bind_identity", () => {
  it("exposes the tool in tools/list", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (res?.result as { tools: { name: string }[] }).tools;
    const tool = tools.find((t) => t.name === "phantom_bind_identity");
    expect(tool).toBeDefined();
    const schema = (tool as unknown as { inputSchema: { required: string[] } }).inputSchema;
    expect(schema.required).toEqual(["agent_id", "attestation_address", "chain_id"]);
  });

  it("reads PHANTOM_IDENTITY_PRIVATE_KEY from the environment only", () => {
    expect(resolveCliConfig([], {})).not.toHaveProperty("identityPrivateKey");
    const config = resolveCliConfig([], { PHANTOM_IDENTITY_PRIVATE_KEY: IDENTITY_KEY });
    expect(config.identityPrivateKey).toBe(IDENTITY_KEY);
    // Invariante AGP-057: jamás por argv.
    expect(resolveCliConfig(["--identity-private-key", IDENTITY_KEY], {}).identityPrivateKey).toBeUndefined();
  });

  it("returns config_required (isError) when no identity key is configured", async () => {
    const handle = createMcpHandler({ apiBaseUrl: "https://phantom.test" });
    const res = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "phantom_bind_identity",
        arguments: { agent_id: "agent-x", attestation_address: ATTESTATION, chain_id: CHAIN_ID },
      },
    });
    const result = res?.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: { code: "config_required" } });
  });

  it("signs the PoP locally and posts the binding to /v1/identity/bind", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      apiKey: "pk_live_test",
      identityPrivateKey: IDENTITY_KEY,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              binding: {
                agent_id: "agent-123",
                public_key: IDENTITY_ADDRESS,
                epoch: 1,
                issued_at: 1700000000,
              },
              phantom_sig: "0xdeadbeef",
            }),
        };
      },
    });

    const res = await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "phantom_bind_identity",
        arguments: {
          agent_id: "agent-123",
          attestation_address: ATTESTATION,
          chain_id: CHAIN_ID,
          epoch: 1,
          issued_at: 1700000000,
        },
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://phantom.test/v1/identity/bind");
    expect(calls[0].init?.method).toBe("POST");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer pk_live_test");
    const body = JSON.parse(calls[0].init?.body as string) as {
      agent_id: string;
      public_key: string;
      issued_at: number;
      epoch: number;
      pop_signature: string;
    };
    expect(body.agent_id).toBe("agent-123");
    expect(body.public_key).toBe(IDENTITY_ADDRESS);
    expect(body.issued_at).toBe(1700000000);
    expect(body.epoch).toBe(1);
    // Verificación cripto: la pop_signature recupera la dirección de la clave.
    const recovered = await ethers.verifyTypedData(
      identityDomain(CHAIN_ID, ATTESTATION),
      IDENTITY_BINDING_TYPES,
      {
        agent_id: body.agent_id,
        public_key: body.public_key,
        issued_at: body.issued_at,
        epoch: body.epoch,
      },
      body.pop_signature
    );
    expect(recovered).toBe(IDENTITY_ADDRESS);

    const result = res?.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ phantom_sig: "0xdeadbeef" });
  });

  it("defaults epoch to 1 and issued_at to now when omitted", async () => {
    const bodies: Record<string, unknown>[] = [];
    const before = Math.floor(Date.now() / 1000);
    const handle = createMcpHandler({
      apiBaseUrl: "https://phantom.test",
      identityPrivateKey: IDENTITY_KEY,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        return { ok: true, status: 200, text: async () => JSON.stringify({ phantom_sig: "0x00" }) };
      },
    });
    await handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "phantom_bind_identity",
        arguments: { agent_id: "agent-defaults", attestation_address: ATTESTATION, chain_id: CHAIN_ID },
      },
    });
    const after = Math.floor(Date.now() / 1000);
    expect(bodies[0].epoch).toBe(1);
    expect(bodies[0].issued_at).toBeGreaterThanOrEqual(before);
    expect(bodies[0].issued_at).toBeLessThanOrEqual(after);
  });
});
