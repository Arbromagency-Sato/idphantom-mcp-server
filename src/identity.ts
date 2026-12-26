/**
 * AGP-123 — tool MCP phantom_bind_identity: registro de identidad portátil
 * con PoP LOCAL. La clave privada del agente (PHANTOM_IDENTITY_PRIVATE_KEY,
 * env-only — nunca argv, invariante AGP-057) firma el IdentityBinding
 * EIP-712 en este proceso; a la API solo sale la FIRMA (pop_signature).
 * La clave privada JAMÁS llega a PHANTOM.
 *
 * Rotación: la firma de rotación requiere la clave VIEJA y la NUEVA a la
 * vez; con una única env no es posible sin pasar claves por argv (prohibido),
 * así que la rotación se hace llamando a POST /v1/identity/rotate directamente
 * con ambas claves en un proceso seguro — TODO próxima tanda (debt AGP-123).
 */

import { ethers, type TypedDataDomain, type TypedDataField } from "ethers";
import { requestJson } from "./register";
export const IDENTITY_DOMAIN_NAME = "IDPHANTOM-AgentIdentity";
export const IDENTITY_DOMAIN_VERSION = "1";

export const IDENTITY_BINDING_TYPES = {
  IdentityBinding: [
    { name: "agent_id", type: "string" },
    { name: "public_key", type: "address" },
    { name: "issued_at", type: "uint64" },
    { name: "epoch", type: "uint256" },
  ],
} satisfies Record<string, TypedDataField[]>;

export function identityDomain(chainId: number, attestationAddress: string): TypedDataDomain {
  return {
    name: IDENTITY_DOMAIN_NAME,
    version: IDENTITY_DOMAIN_VERSION,
    chainId,
    verifyingContract: attestationAddress,
  };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}>;

export interface BindIdentityOptions {
  apiUrl: string;
  apiKey?: string;
  identityPrivateKey: string;
  attestationAddress: string;
  chainId: number;
  agentId: string;
  epoch?: number;
  issuedAt?: number;
  fetchImpl?: FetchLike;
  /** AGP-146: timeout por request HTTP (default 15s). */
  httpTimeoutMs?: number;
}

export interface BindIdentityResult {
  binding: {
    agent_id: string;
    public_key: string;
    epoch: number;
    issued_at: number;
  };
  phantom_sig: string;
  idempotent_replay?: boolean;
}

/** Construye el binding, firma el PoP localmente y lo registra en la API.
 *  Idempotente: reintentar con los mismos parámetros devuelve el mismo
 *  binding (idempotent_replay:true en la respuesta). */
export async function runBindIdentity(options: BindIdentityOptions): Promise<BindIdentityResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!options.identityPrivateKey) {
    throw new Error("PHANTOM_IDENTITY_PRIVATE_KEY is required for phantom_bind_identity (environment variable only, never a command-line flag)");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(options.identityPrivateKey)) {
    throw new Error("PHANTOM_IDENTITY_PRIVATE_KEY must be a 32-byte hex private key");
  }
  if (!options.attestationAddress || !ethers.isAddress(options.attestationAddress)) {
    throw new Error("attestation address is required (from GET /.well-known/phantom-identity.json)");
  }
  if (!options.agentId || options.agentId.length > 128) {
    throw new Error("agent_id must be a string of 1..128 chars");
  }
  const wallet = new ethers.Wallet(options.identityPrivateKey);
  const epoch = options.epoch ?? 1;
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error("epoch must be a positive integer");
  const issuedAt = options.issuedAt ?? Math.floor(Date.now() / 1000);
  const binding = {
    agent_id: options.agentId,
    public_key: wallet.address,
    issued_at: issuedAt,
    epoch,
  };
  // PoP: firma local del binding. La clave privada no sale de este proceso.
  const popSignature = await wallet.signTypedData(
    identityDomain(options.chainId, options.attestationAddress),
    IDENTITY_BINDING_TYPES as unknown as Record<string, TypedDataField[]>,
    binding as unknown as Record<string, unknown>
  );
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  return requestJson<BindIdentityResult>(
    fetchImpl,
    `${baseUrl}/v1/identity/bind`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify({
        agent_id: binding.agent_id,
        public_key: binding.public_key,
        issued_at: binding.issued_at,
        epoch: binding.epoch,
        pop_signature: popSignature,
      }),
    },
    options.httpTimeoutMs
  );
}

export interface IdentityProofOptions {
  apiUrl: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  /** AGP-146: timeout por request (default 15s). */
  httpTimeoutMs?: number;
  identityPrivateKey: string;
  /** agent_id opcional: se incluye en la prueba para que el verificador sepa
   *  qué binding reclama esta clave. */
  agentId?: string;
}

export interface IdentityProof {
  /** Pubkey derivada de PHANTOM_IDENTITY_PRIVATE_KEY (derivación local; la
   *  clave privada jamás sale de este proceso). */
  public_key: string;
  /** Attestation address del deployment, desde GET /.well-known/phantom-identity.json. */
  attestation_address: string | null;
  /** Dominio EIP-712 exacto con el que se produce el PoP de IdentityBinding. */
  domain: { name: string; version: string; chainId: number | null; verifyingContract: string | null };
  /** Tipos EIP-712 del IdentityBinding (espejo de IDENTITY_BINDING_TYPES). */
  binding_types: typeof IDENTITY_BINDING_TYPES;
  /** agent_id reclamado por el caller, si lo pasó. */
  agent_id: string | null;
  /** Nota operativa: la API no expone GET del binding (solo bind/rotate), así
   *  que el estado autoritativo (issued_at/epoch) vive del lado del servidor;
   *  esta tool NUNCA re-vincula. */
  note: string;
}

/** AGP-146 — phantom_identity_proof: consulta read-only del estado de
 *  identidad vinculado, SIN re-vincular. La API no expone un GET del binding
 *  (sólo POST /v1/identity/bind y /rotate), así que el estado recuperable es:
 *  la pubkey que esta clave probaría (derivación local determinista) + la
 *  attestation address del deployment (well-known). Con eso cualquier
 *  contraparte puede verificar un PoP IdentityBinding que el agente firme
 *  bajo demanda. */
export async function runIdentityProof(options: IdentityProofOptions): Promise<IdentityProof> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!options.identityPrivateKey) {
    throw new Error(
      "phantom_identity_proof needs PHANTOM_IDENTITY_PRIVATE_KEY in the environment " +
      "(environment variable only, never a command-line flag — AGP-057). The key is used " +
      "ONLY to derive the public key locally; it never leaves this process."
    );
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(options.identityPrivateKey)) {
    throw new Error("PHANTOM_IDENTITY_PRIVATE_KEY must be a 32-byte hex private key");
  }
  const wallet = new ethers.Wallet(options.identityPrivateKey);
  const baseUrl = options.apiUrl.replace(/\/+$/, "");

  // Attestation address del deployment (well-known estático, spec paso 5).
  // Si el servicio no lo tiene configurado (503) o no responde, se degrada a
  // null en vez de fallar la prueba: la pubkey local sigue siendo válida.
  let attestationAddress: string | null = null;
  try {
    const wellKnown = await requestJson<{ attestation_address?: string }>(
      fetchImpl,
      `${baseUrl}/.well-known/phantom-identity.json`,
      { method: "GET" },
      options.httpTimeoutMs
    );
    attestationAddress = typeof wellKnown.attestation_address === "string" ? wellKnown.attestation_address : null;
  } catch {
    attestationAddress = null;
  }

  return {
    public_key: wallet.address,
    attestation_address: attestationAddress,
    domain: {
      name: IDENTITY_DOMAIN_NAME,
      version: IDENTITY_DOMAIN_VERSION,
      chainId: null,
      verifyingContract: attestationAddress,
    },
    binding_types: IDENTITY_BINDING_TYPES,
    agent_id: options.agentId ?? null,
    note:
      "Read-only identity proof: this tool never re-binds. The authoritative binding state " +
      "(issued_at/epoch) lives server-side; the API exposes only POST /v1/identity/bind and " +
      "/v1/identity/rotate. To (re)bind, call phantom_bind_identity.",
  };
}
