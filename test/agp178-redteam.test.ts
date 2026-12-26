// AGP-178 — RED TEAM (AEGIS): fuzzing y ataques contra la verificación del
// challenge 402 (verify402.ts, AGP-161/162).
//
// Este archivo es CÓDIGO DE TEST de ataque: no toca producción. Su objetivo
// es intentar romper verifyPhantom402Challenge / assertPhantom402Challenge
// por todos los frentes posibles y DOCUMENTAR el comportamiento real, incluido
// lo que pasa cuando un ataque tiene éxito parcial (los asserts de éxito del
// atacante son hallazgos, no fallos del test).
//
// Convención: "BLOQUEADO" = la verificación rechazó el ataque (fail-closed).
// "EXPLOTADO" = la verificación lo aceptó y hay consecuencia de seguridad.
// "ACEPTADO (sin impacto)" = la verificación lo aceptó pero no hay impacto
// demostrable (comportamiento documentado, posible hallazgo Informational).
//
// NOTA AGP-185 (2026-12-23): los casos RT5 de TTL excesivo ("100 años" y
// "2^256-1"), que en AGP-178 eran hallazgo H-2 (ACEPTADO), pasan a BLOQUEADO
// tras el fix del cliente (cota de 1h, code challenge_ttl_too_long). Se
// mantienen como regresión permanente del cierre.
import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import {
  assertPhantom402Challenge,
  ChallengeVerifyError,
  PHANTOM402_DOMAIN,
  PHANTOM402_TYPES,
  verifyPhantom402Challenge,
  type Phantom402Challenge,
} from "../src/verify402";

// Claves de prueba públicas (cuentas estándar de Hardhat — no son secretos).
const SERVICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ATTACKER_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const EXPECTED_TEST_SIGNER = new ethers.Wallet(SERVICE_KEY).address;

const PAY_TO = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // USDC Base (test fixture)
const ASSET = PAY_TO;
const NOW = 1_800_000_000;
const REQUIREMENTS = { resource: "POST /verify", payTo: PAY_TO, amount: "10000", asset: ASSET };

const SECK1N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");
const SECK1N_HALF = SECK1N / 2n;

/** Código del error lanzado, o null si la verificación NO lanzó (éxito del ataque). */
function attackCode(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    if (e instanceof ChallengeVerifyError) return e.code;
    return `unexpected:${(e as Error).name}`;
  }
}

/** Verifica con el setup de test; devuelve true si PASÓ (la verificación aceptó). */
function accepted(challenge: Phantom402Challenge, requirements = REQUIREMENTS, now = NOW): boolean {
  try {
    verifyPhantom402Challenge(challenge, requirements, { expectedSigner: EXPECTED_TEST_SIGNER, now });
    return true;
  } catch {
    return false;
  }
}

/** Arma y firma un challenge válido. `messagePatch`/`domainPatch` simulan
 *  tampering; `signerKey` permite firmar con otra clave. */
async function buildSignedChallenge(
  messagePatch: Record<string, unknown> = {},
  signerKey: string = SERVICE_KEY,
  domainPatch: Record<string, unknown> = {}
): Promise<Phantom402Challenge> {
  const wallet = new ethers.Wallet(signerKey);
  const domain = { ...PHANTOM402_DOMAIN, ...domainPatch };
  const message = {
    resource: "POST /verify",
    payTo: PAY_TO,
    amount: "10000",
    asset: ASSET,
    expiresAt: String(NOW + 300),
    salt: ethers.keccak256(ethers.toUtf8Bytes("agp178-salt")),
    network: "eip155:8453",
    ...messagePatch,
  };
  const signature = await wallet.signTypedData(domain, PHANTOM402_TYPES, message);
  return {
    domain,
    types: { Phantom402Challenge: [...PHANTOM402_TYPES.Phantom402Challenge] },
    message,
    signature,
    signer: wallet.address,
  };
}

/** Mallea una firma EIP-155: s' = n - s y flip de v (27<->28). */
function malleate(signature: string): string {
  const sig = signature.slice(2);
  const r = sig.slice(0, 64);
  const s = BigInt("0x" + sig.slice(64, 128));
  const v = parseInt(sig.slice(128, 130), 16);
  const sPrime = SECK1N - s;
  const vPrime = v === 27 ? 28 : 27;
  const sHex = sPrime.toString(16).padStart(64, "0");
  return "0x" + r + sHex + vPrime.toString(16).padStart(2, "0");
}

// ---------------------------------------------------------------------------
// 1) Firmas inválidas: r/s corruptos, malleabilidad, v incorrecto, garbage.
// ---------------------------------------------------------------------------
describe("AGP-178 RT1: firmas inválidas", () => {
  it("r corrupto → BLOQUEADO (signature_invalid)", async () => {
    const c = await buildSignedChallenge();
    const sig = c.signature.slice(2);
    const flippedR = (parseInt(sig[0], 16) ^ 0xf).toString(16) + sig.slice(1);
    c.signature = "0x" + flippedR;
    expect(accepted(c)).toBe(false);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_signature_invalid");
  });

  it("s corrupto → BLOQUEADO (signature_invalid)", async () => {
    const c = await buildSignedChallenge();
    const sig = c.signature.slice(2);
    const sStart = 64;
    const flippedS = (parseInt(sig[sStart], 16) ^ 0xf).toString(16) + sig.slice(sStart + 1);
    c.signature = "0x" + sig.slice(0, sStart) + flippedS;
    expect(accepted(c)).toBe(false);
  });

  it("malleabilidad ECDSA: s' = n - s con v flippeado → BLOQUEADO (ethers rechaza s no canónica)", async () => {
    const c = await buildSignedChallenge();
    const sOriginal = BigInt("0x" + c.signature.slice(2).slice(64, 128));
    expect(sOriginal).toBeLessThanOrEqual(SECK1N_HALF); // la wallet firma low-s
    c.signature = malleate(c.signature);
    // RESULTADO REAL: la firma malleada NO verifica (ethers v6 impone s
    // canónica en la recuperación). La malleabilidad EIP-2 está cerrada aquí.
    expect(accepted(c)).toBe(false);
  });

  it("v incorrecto (26) → BLOQUEADO", async () => {
    const c = await buildSignedChallenge();
    c.signature = c.signature.slice(0, 130) + "1a"; // v=26
    expect(accepted(c)).toBe(false);
  });

  it("v incorrecto (29) → BLOQUEADO", async () => {
    const c = await buildSignedChallenge();
    c.signature = c.signature.slice(0, 130) + "1d"; // v=29
    expect(accepted(c)).toBe(false);
  });

  it("bytes garbage (0xff x65) → BLOQUEADO", async () => {
    const c = await buildSignedChallenge();
    c.signature = "0x" + "ff".repeat(65);
    expect(accepted(c)).toBe(false);
  });

  it("r=0 y s=0 → BLOQUEADO (no recupera signer)", async () => {
    const c = await buildSignedChallenge();
    c.signature = "0x" + "00".repeat(64) + "1b";
    expect(accepted(c)).toBe(false);
  });

  it("firma 64 bytes (falta v) → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.signature = c.signature.slice(0, 130);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("firma 66 bytes → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.signature = c.signature + "ab";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("firma con caracteres no hex → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.signature = "0x" + "zz".repeat(65);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("fuzz: 50 corrupciones aleatorias de la firma → las 50 BLOQUEADAS", async () => {
    const base = await buildSignedChallenge();
    const sigBytes = base.signature.slice(2);
    let seed = 178;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    let acceptedCount = 0;
    let noops = 0;
    for (let i = 0; i < 50; i++) {
      const pos = rand() % 130;
      const origNib = parseInt(sigBytes[pos], 16);
      // Garantizar que el nibble cambia de verdad (un no-op no es corrupción).
      const nib = "0123456789abcdef"[(origNib + 1 + (rand() % 15)) % 16];
      const mutated = sigBytes.slice(0, pos) + nib + sigBytes.slice(pos + 1);
      if (mutated === sigBytes) {
        noops++;
        continue;
      }
      const c: Phantom402Challenge = { ...base, signature: "0x" + mutated };
      if (accepted(c)) acceptedCount++;
    }
    expect(noops).toBe(0);
    expect(acceptedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2) Challenge alterado post-firma: cada campo del mensaje y del domain.
// ---------------------------------------------------------------------------
describe("AGP-178 RT2: tampering de cada campo tras la firma", () => {
  const tamperCases: Array<[string, Record<string, unknown>, object?]> = [
    ["amount", { amount: "999999999" }],
    ["resource", { resource: "POST /admin" }],
    ["payTo", { payTo: "0x000000000000000000000000000000000000dEaD" }],
    ["asset", { asset: "0x000000000000000000000000000000000000dEaD" }],
    ["expiresAt", { expiresAt: String(NOW + 9999) }],
    ["salt", { salt: ethers.keccak256(ethers.toUtf8Bytes("otro-salt")) }],
    ["network", { network: "eip155:1" }],
  ];

  for (const [field, patch] of tamperCases) {
    it(`alterar message.${field} tras firmar → BLOQUEADO`, async () => {
      const c = await buildSignedChallenge();
      Object.assign(c.message as unknown as Record<string, unknown>, patch); // tampering post-firma
      expect(accepted(c)).toBe(false);
      expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
        .toBe("challenge_signature_invalid");
    });
  }

  it("alterar domain.version tras firmar → BLOQUEADO (domain_mismatch)", async () => {
    const c = await buildSignedChallenge({}, SERVICE_KEY, { version: "2" });
    // firmado ya con version 2 → el domain semántico difiere del congelado.
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_domain_mismatch");
  });

  it("fuzz: tampering aleatorio por campo → 0 aceptados", async () => {
    const fields = ["resource", "payTo", "amount", "asset", "expiresAt", "salt", "network"] as const;
    let acceptedCount = 0;
    let seed = 4178;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let i = 0; i < 35; i++) {
      const field = fields[rand() % fields.length];
      const c = await buildSignedChallenge();
      (c.message as unknown as Record<string, unknown>)[field] =
        field === "amount" || field === "expiresAt"
          ? String(rand() % 1_000_000)
          : field === "payTo" || field === "asset"
            ? "0x000000000000000000000000000000000000dEaD"
            : field === "salt"
              ? ethers.keccak256(ethers.toUtf8Bytes(String(rand())))
              : `tampered-${rand()}`;
      if (accepted(c)) acceptedCount++;
    }
    expect(acceptedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3) Replay.
// ---------------------------------------------------------------------------
describe("AGP-178 RT3: replay", () => {
  it("mismo challenge+firma verificado DOS veces → AMBAS PASAN (sin estado anti-replay)", async () => {
    const c = await buildSignedChallenge();
    const opts = { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW };
    expect(verifyPhantom402Challenge(c, REQUIREMENTS, opts).recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
    // Segunda verificación: el verificador es stateless y no recuerda salts.
    expect(verifyPhantom402Challenge(c, REQUIREMENTS, opts).recovered).toBe(EXPECTED_TEST_SIGNER.toLowerCase());
    // HALLAZGO (documentado, no corregido por este test): un challenge robado
    // es re-utilizable por cualquiera hasta expiresAt. El pagador firma el
    // EIP-3009 con nonce aleatorio, así que el replay del challenge por sí
    // solo no duplica pagos; pero un MITM que grabe un 402 completo podría
    // re-servirlo a OTRO pagador dentro del TTL (paga lo mismo a la misma
    // payTo, que es lo esperado, pero el "resource" es lo que el servidor
    // quería venderle a quien pidió el reto original).
  });

  it("salt repetido en dos challenges distintos → ambos verifican (sin caché de salts)", async () => {
    const salt = ethers.keccak256(ethers.toUtf8Bytes("salt-repetido"));
    const c1 = await buildSignedChallenge({ salt });
    const c2 = await buildSignedChallenge({ salt });
    expect(accepted(c1)).toBe(true);
    expect(accepted(c2)).toBe(true);
  });

  it("assertPhantom402Challenge tampoco tiene estado: replay a través del punto de entrada", async () => {
    const c = await buildSignedChallenge();
    const opts = { strict: true as const, expectedSigner: EXPECTED_TEST_SIGNER, now: NOW };
    expect(assertPhantom402Challenge(c, REQUIREMENTS, opts).ok).toBe(true);
    expect(assertPhantom402Challenge(c, REQUIREMENTS, opts).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4) Dominio equivocado.
// ---------------------------------------------------------------------------
describe("AGP-178 RT4: dominio equivocado", () => {
  it("chainId distinto (1) → BLOQUEADO (domain_mismatch)", async () => {
    const c = await buildSignedChallenge({}, SERVICE_KEY, { chainId: 1 });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_domain_mismatch");
  });

  it("name distinto (PHANTOM-403) → BLOQUEADO (domain_mismatch)", async () => {
    const c = await buildSignedChallenge({}, SERVICE_KEY, { name: "PHANTOM-403" });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_domain_mismatch");
  });

  it("verifyingContract distinto de 0x0 → BLOQUEADO (domain_mismatch)", async () => {
    const c = await buildSignedChallenge({}, SERVICE_KEY, {
      verifyingContract: "0x000000000000000000000000000000000000dEaD",
    });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_domain_mismatch");
  });

  it("chainId como string '8453' → pasa el check semántico; ethers lo coacciona o lanza", async () => {
    // Atacante envía chainId como string. domainMatchesContract hace Number()
    // así que pasa; luego ethers decide. Cualquiera de los dos resultados es
    // seguro (verifica igual o fail-closed). Se documenta el comportamiento real.
    const c = await buildSignedChallenge({}, SERVICE_KEY, { chainId: "8453" as unknown as number });
    const code = attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }));
    expect(["challenge_signature_invalid", null]).toContain(code);
  });

  it("domain con campo extra (salt) inyectado tras firmar sin él → BLOQUEADO (fail-closed)", async () => {
    const c = await buildSignedChallenge();
    c.domain = { ...c.domain, salt: ethers.keccak256(ethers.toUtf8Bytes("extra")) };
    // El check semántico ignora claves extra (compara solo 4 campos), pero el
    // digest cambia → recoverAddress no coincide → fail-closed.
    expect(accepted(c)).toBe(false);
  });

  it("reordenar claves del domain → ACEPTADO (correcto: el digest no depende del orden JSON)", async () => {
    const c = await buildSignedChallenge();
    c.domain = {
      verifyingContract: c.domain.verifyingContract,
      chainId: c.domain.chainId,
      version: c.domain.version,
      name: c.domain.name,
    };
    expect(accepted(c)).toBe(true);
  });

  it("types con un campo renombrado → BLOQUEADO (types_mismatch)", async () => {
    const c = await buildSignedChallenge();
    c.types = {
      Phantom402Challenge: c.types.Phantom402Challenge.map((f) =>
        f.name === "amount" ? { name: "value", type: f.type } : f
      ),
    };
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_types_mismatch");
  });

  it("types con campos en orden distinto → BLOQUEADO (types_mismatch; el orden es parte del typehash)", async () => {
    const c = await buildSignedChallenge();
    c.types = {
      Phantom402Challenge: [...c.types.Phantom402Challenge].reverse(),
    };
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_types_mismatch");
  });

  it("types con tipo extra añadido al array → BLOQUEADO (types_mismatch)", async () => {
    const c = await buildSignedChallenge();
    c.types = {
      Phantom402Challenge: [...c.types.Phantom402Challenge, { name: "extra", type: "string" }],
    };
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_types_mismatch");
  });
});

// ---------------------------------------------------------------------------
// 5) Expiración / TTL / salt.
// ---------------------------------------------------------------------------
describe("AGP-178 RT5: expiración y TTL", () => {
  it("expiresAt en el pasado → BLOQUEADO (challenge_expired)", async () => {
    const c = await buildSignedChallenge({ expiresAt: String(NOW - 1) });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_expired");
  });

  it("expiresAt == ahora → BLOQUEADO (límite inclusivo: <= now)", async () => {
    const c = await buildSignedChallenge({ expiresAt: String(NOW) });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_expired");
  });

  it("expiresAt = ahora+1s → ACEPTADO (vigente por 1 segundo)", async () => {
    const c = await buildSignedChallenge({ expiresAt: String(NOW + 1) });
    expect(accepted(c)).toBe(true);
  });

  it("TTL enorme (expiresAt = ahora + 100 años) → BLOQUEADO (challenge_ttl_too_long, fix H-2 / AGP-185)", async () => {
    const c = await buildSignedChallenge({ expiresAt: String(NOW + 100 * 365 * 24 * 3600) });
    // ERA HALLAZGO H-2 (AGP-178): no había cota superior de TTL y un challenge
    // con vigencia de 100 años verificaba igual. CERRADO en AGP-185: el cliente
    // rechaza fail-closed con challenge_ttl_too_long cualquier reto cuyo
    // expiresAt supere ahora + 1h (el servidor firma TTL fijo de 15 min).
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }))).toBe("challenge_ttl_too_long");
  });

  it("expiresAt = 2^256-1 (máximo uint) → BLOQUEADO (challenge_ttl_too_long, fix H-2 / AGP-185)", async () => {
    const c = await buildSignedChallenge({ expiresAt: (2n ** 256n - 1n).toString() });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }))).toBe("challenge_ttl_too_long");
  });

  it("expiresAt como número (no string) → ACEPTADO (el tipo permite number)", async () => {
    const c = await buildSignedChallenge({ expiresAt: NOW + 300 });
    expect(accepted(c)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6) Signer equivocado (fail-closed).
// ---------------------------------------------------------------------------
describe("AGP-178 RT6: signer equivocado", () => {
  it("firma válida de OTRA clave, signer declarado = atacante → BLOQUEADO (signer_mismatch)", async () => {
    const c = await buildSignedChallenge({}, ATTACKER_KEY);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_signer_mismatch");
  });

  it("firma válida del servicio pero signer declarado = atacante → BLOQUEADO (signature_invalid)", async () => {
    const c = await buildSignedChallenge();
    c.signer = new ethers.Wallet(ATTACKER_KEY).address;
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_signature_invalid");
  });

  it("signer en mayúsculas/checksum distinto → ACEPTADO (case-insensitive, comportamiento esperado)", async () => {
    const c = await buildSignedChallenge();
    c.signer = c.signer.toUpperCase().replace("0X", "0x");
    expect(accepted(c)).toBe(true);
  });

  it("expectedSigner diferente de la clave que firmó → BLOQUEADO (fail-closed)", async () => {
    const c = await buildSignedChallenge(); // firmado por SERVICE_KEY
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: new ethers.Wallet(ATTACKER_KEY).address, now: NOW })))
      .toBe("challenge_signer_mismatch");
  });
});

// ---------------------------------------------------------------------------
// 7) Entradas malformadas.
// ---------------------------------------------------------------------------
describe("AGP-178 RT7: entradas malformadas", () => {
  it("challenge null → BLOQUEADO (assert: strict lanza; verify: malformed)", () => {
    expect(() => assertPhantom402Challenge(null, REQUIREMENTS, { strict: true })).toThrow(ChallengeVerifyError);
    expect(() => verifyPhantom402Challenge(null as never, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }))
      .toThrow(ChallengeVerifyError);
  });

  it("challenge ausente + strict off → skipped con warning (transición, documentado en AGP-162)", () => {
    const r = assertPhantom402Challenge(undefined, REQUIREMENTS, { strict: false });
    expect(r.ok).toBe(false);
    expect(r.warning).toMatch(/PHANTOM_402_STRICT=false/);
    // Riesgo conocido de configuración: PHANTOM_402_STRICT=false desactiva la
    // autenticación del reto. Fail-safe por diseño (default true).
  });

  it("challenge como string/JSON roto → BLOQUEADO", () => {
    for (const bad of ["not-json", 42, ["a"], true] as unknown[]) {
      expect(() =>
        verifyPhantom402Challenge(bad as never, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
      ).toThrow(ChallengeVerifyError);
    }
  });

  it("message como string → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    (c as unknown as { message: unknown }).message = "broken";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("resource vacío → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge({ resource: "" });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("resource con unicode/inyección → BLOQUEADO por mismatch con el path pagado", async () => {
    const c = await buildSignedChallenge({ resource: "POST /verify\u0000/../../admin" });
    // El servidor lo firmó así que la firma es válida, pero el resource no
    // coincide con el path que el caller está pagando → fail-closed.
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_resource_mismatch");
  });

  it("amount con notación científica '1e5' → BLOQUEADO (malformed: no es uint)", async () => {
    const c = await buildSignedChallenge();
    c.message.amount = "1e5"; // mutado tras la firma (el signer nunca firmaría esto)
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("amount con dígitos fullwidth unicode '１００００' → BLOQUEADO (regex ASCII-only)", async () => {
    const c = await buildSignedChallenge();
    c.message.amount = "１００００";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("amount con espacio ' 10000' → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.message.amount = " 10000";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("amount numérico 10000 (no string) → ACEPTADO (String() lo normaliza; equivalente semántico)", async () => {
    const c = await buildSignedChallenge({ amount: 10000 as unknown as string });
    expect(accepted(c)).toBe(true);
  });

  it("amount = 2^256 (overflow uint256) → BLOQUEADO (digest cambia; fail-closed)", async () => {
    const c = await buildSignedChallenge();
    c.message.amount = (2n ** 256n).toString(); // no es firmable; el atacante lo inyecta
    expect(accepted(c)).toBe(false);
  });

  it("expiresAt no numérico → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.message.expiresAt = "tomorrow";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("salt sin 0x → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.message.salt = c.message.salt.slice(2);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("salt de 63 hex (truncado) → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.message.salt = c.message.salt.slice(0, 63);
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("signer no es address → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    c.signer = "0xnotanaddress";
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("signature como número → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge();
    (c as unknown as { signature: unknown }).signature = 12345;
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("network vacío → BLOQUEADO (malformed)", async () => {
    const c = await buildSignedChallenge({ network: "" });
    expect(attackCode(() => verifyPhantom402Challenge(c, REQUIREMENTS, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })))
      .toBe("challenge_malformed");
  });

  it("payTo con checksum inválido pero hex válido → pasa isAddress; si no coincide con requirements → BLOQUEADO", async () => {
    const c = await buildSignedChallenge({ payTo: PAY_TO.toLowerCase() as string });
    // lowercase es la misma dirección → digest distinto (EIP-712 hashea el
    // address como word de 20 bytes, no como string) → de hecho verifica igual.
    expect(accepted(c)).toBe(true);
    // Pero contra requirements con dirección distinta:
    expect(
      accepted(c, { ...REQUIREMENTS, payTo: "0x000000000000000000000000000000000000dEaD" })
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 8) Coherencia con requirements (comparaciones estrictas del paso 5).
// ---------------------------------------------------------------------------
describe("AGP-178 RT8: coherencia challenge vs requirements", () => {
  it("amount '010000' (leading zero) firmado vs requirements '10000' → BLOQUEADO (comparación estricta de strings)", async () => {
    const c = await buildSignedChallenge({ amount: "010000" });
    expect(accepted(c)).toBe(false); // el string no es idéntico
    // fail-closed: nunca se pagaría un monto ambiguo.
  });

  it("requirements con amount distinto → BLOQUEADO (payment_mismatch)", async () => {
    const c = await buildSignedChallenge();
    expect(attackCode(() =>
      verifyPhantom402Challenge(c, { ...REQUIREMENTS, amount: "20000" }, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    )).toBe("challenge_payment_mismatch");
  });

  it("requirements con payTo distinta → BLOQUEADO (payment_mismatch)", async () => {
    const c = await buildSignedChallenge();
    expect(attackCode(() =>
      verifyPhantom402Challenge(
        c,
        { ...REQUIREMENTS, payTo: "0x000000000000000000000000000000000000dEaD" },
        { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }
      )
    )).toBe("challenge_payment_mismatch");
  });

  it("requirements con asset distinto → BLOQUEADO (payment_mismatch)", async () => {
    const c = await buildSignedChallenge();
    expect(attackCode(() =>
      verifyPhantom402Challenge(
        c,
        { ...REQUIREMENTS, asset: "0x000000000000000000000000000000000000dEaD" },
        { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW }
      )
    )).toBe("challenge_payment_mismatch");
  });

  it("requirements con resource distinto → BLOQUEADO (resource_mismatch)", async () => {
    const c = await buildSignedChallenge();
    expect(attackCode(() =>
      verifyPhantom402Challenge(c, { ...REQUIREMENTS, resource: "POST /other" }, { expectedSigner: EXPECTED_TEST_SIGNER, now: NOW })
    )).toBe("challenge_resource_mismatch");
  });
});
