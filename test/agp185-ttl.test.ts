// AGP-185 (H-2 red team AGP-178): cota de TTL máximo en la verificación del
// reto 402 del cliente MCP. Un reto con expiresAt a más de 1h en el futuro
// amplía la ventana de replay del compromiso firmado; el servidor firma con
// TTL fijo de 15 min, así que >1h solo puede ser mala configuración o un reto
// re-firmado. Debe rechazarse fail-closed con code "challenge_ttl_too_long".
// Cobertura:
//  - expiresAt = now + 2h  → rechazado (challenge_ttl_too_long).
//  - expiresAt = now + 5min → verifica ok.
//  - expiresAt = now + 1h exacto → verifica ok (la cota es estricta: > 1h).
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import {
  PHANTOM402_DOMAIN,
  PHANTOM402_TYPES,
  verifyPhantom402Challenge,
  ChallengeVerifyError,
  type Phantom402Challenge,
} from "../src/verify402";

// Clave de prueba pública (cuenta estándar de Hardhat — no es un secreto).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NOW = 1_800_000_000;
const REQUIREMENTS = { resource: "POST /verify", payTo: PAY_TO, amount: "10000", asset: ASSET };

/** Arma y firma un challenge bien formado con expiresAt relativo a NOW. */
async function buildSignedChallenge(expiresAt: number): Promise<Phantom402Challenge> {
  const wallet = new ethers.Wallet(SERVICE_KEY);
  const message = {
    resource: "POST /verify",
    payTo: PAY_TO,
    amount: "10000",
    asset: ASSET,
    expiresAt: String(expiresAt),
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp185-ttl-test-salt")),
    network: "eip155:8453",
  };
  const signature = await wallet.signTypedData(PHANTOM402_DOMAIN, PHANTOM402_TYPES, message);
  return {
    domain: { ...PHANTOM402_DOMAIN },
    types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] },
    message,
    signature,
    signer: wallet.address,
  };
}

describe("AGP-185 (H-2): cota de TTL del challenge 402", () => {
  it("rechaza expiresAt = now + 2h con code challenge_ttl_too_long (fail-closed)", async () => {
    const challenge = await buildSignedChallenge(NOW + 2 * 3600);
    let caught: ChallengeVerifyError | undefined;
    try {
      verifyPhantom402Challenge(challenge, REQUIREMENTS, {
        expectedSigner: EXPECTED_TEST_SIGNER,
        now: NOW,
      });
    } catch (e) {
      caught = e as ChallengeVerifyError;
    }
    expect(caught).toBeInstanceOf(ChallengeVerifyError);
    expect(caught?.code).toBe("challenge_ttl_too_long");
    expect(caught?.message).toMatch(/TTL excesivo/);
  });

  it("acepta expiresAt = now + 5min (dentro de la cota de 1h)", async () => {
    const challenge = await buildSignedChallenge(NOW + 300);
    const result = verifyPhantom402Challenge(challenge, REQUIREMENTS, {
      expectedSigner: EXPECTED_TEST_SIGNER,
      now: NOW,
    });
    expect(result.recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
  });

  it("acepta expiresAt = now + 1h exacto (la cota rechaza solo > 1h)", async () => {
    const challenge = await buildSignedChallenge(NOW + 3600);
    const result = verifyPhantom402Challenge(challenge, REQUIREMENTS, {
      expectedSigner: EXPECTED_TEST_SIGNER,
      now: NOW,
    });
    expect(result.recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
  });

  it("la cota no regresa: expiresAt pasado sigue rechazándose como challenge_expired", async () => {
    const challenge = await buildSignedChallenge(NOW - 1);
    expect(() =>
      verifyPhantom402Challenge(challenge, REQUIREMENTS, {
        expectedSigner: EXPECTED_TEST_SIGNER,
        now: NOW,
      })
    ).toThrowError(/expirado/);
  });
});
