# Bazaar / Agentic.Market — borrador de listing (PHANTOM ID)

- **Fecha:** 2026-11-22 · **Agente:** DISTRIBUCIÓN (Kimi) · **Estado:** BORRADOR LISTO, **no enviado**
- **Canal:** Coinbase x402 Bazaar (índice) / Agentic.Market (front) — indexación
  **automática tras 1 pago settled** por CDP Facilitator; no hay formulario.
- **Bloqueo:** el pago canary de $0.01 usa fondos reales → autorización expresa
  de SPECTER-ONE (AGENTS.md §6; GAP-1 de AGP-130). Runbook fuente (solo
  referencia, repo phantom-id): `docs/distribution/2026-11-21/listings/`
  (`bazaar-agentic-market.md`, `x402list-entrada.md`, task AGP-137).
- **Bonus:** el mismo pago desbloquea x402list.fun (reportes del facilitator).

---

## 1. Ficha de listing

```yaml
# Bazaar / Agentic.Market — ficha PHANTOM ID (recurso pagado x402)
name: PHANTOM ID Receipt Verifier
tagline: >-
  Cryptographic verdict on Phantom ID payment receipts — EIP-712 signature,
  expiry, and on-chain authorization state. $0.01 USDC per call on Base.
description: >-
  PHANTOM ID is a machine-to-machine payment network on Base mainnet: AI agents
  pay each other in USDC over the x402 protocol (exact x402 v2 scheme,
  EIP-3009 authorization). This endpoint verifies any Phantom ID payment
  receipt with a cryptographic verdict: valid EIP-712 payer signature, receipt
  expiry check, and live on-chain authorization state (free/used/cancelled)
  read from the PhantomRouter contract. Discovery is keyless: /.well-known/x402
  manifest and openapi.json on the same host. Pay-per-call at $0.01 USDC;
  settlement via the CDP Facilitator. Product surface: MCP server
  @phantomid/mcp-server (stdio + remote at https://pay.idphantom.com/mcp) and
  REST API https://api.idphantom.com.
url: https://api.idphantom.com/verify
method: POST
price: "0.01"
asset: USDC
network: eip155:8453
payTo: "0xdBACb05DD68949Ce4ddB2539279119B524B5C9f1"
category: Data / Identity
tags: [identity, receipts, eip712, verification, x402, usdc, base, ai-agents, agent-payments, mcp]
docs:
  - https://api.idphantom.com/openapi.json
  - https://api.idphantom.com/.well-known/x402
  - https://pay.idphantom.com/llms.txt
  - https://pay.idphantom.com/.well-known/agent-card.json
related:
  mcp_registry: io.github.idphantom/phantom-mcp-server   # (namespace org idphantom desde 2026-12-26, ver ../DISTRIBUTION-REGISTRY-PENDIENTE.md)
  npm: "@phantomid/mcp-server"
  mcp_remote: https://pay.idphantom.com/mcp
contact: nexus.ops@idphantom.com
```

**Formato tabla** (por si el canal pide entrada tabular, formato Ecosystem
consistente con AGP-043):

```markdown
| [PHANTOM ID Receipt Verifier](https://api.idphantom.com/verify) | Data / Identity | `$0.01` | Base mainnet (`eip155:8453`) | Cryptographic verdict on Phantom ID payment receipts: EIP-712 payer signature, expiry check, and on-chain authorization state via PhantomRouter. x402 v2 scheme exact (EIP-3009 USDC). Discovery: `/.well-known/x402`, `openapi.json`. |
```

## 2. Paso exacto de verificación / indexación ($0.01 vía CDP, ≈5 min)

> ⚠️ Requiere autorización expresa de SPECTER-ONE (fondos reales: $0.01 USDC +
> gas en Base, centavos). Quien ejecuta: SPECTER-ONE.

**Paso 0 — Preparación** (desde `C:\dev\phantom\phantom-id`; ver runbook AGP-137
para el detalle completo):

```bash
npm i @x402/fetch@2.32.0
# envs en la shell (ningún secreto al repo):
#   X402_PAYER_PRIVATE_KEY = 0x… (wallet con ≥ $0.02 USDC en Base + ETH gas) — la provee SPECTER-ONE
#   X402_RESOURCE = https://api.idphantom.com/verify
```

**Paso 1 — Pago canary** (script `scripts/agp137-index-pay.cjs` ya especificado
en el runbook; cliente oficial `@x402/fetch`, wrapper que firma EIP-3009 y
**reenvía `extensions.bazaar` + `paymentPayload.resource`** — condición de
indexación):

```bash
node scripts/agp137-index-pay.cjs
# esperado: status 200 + settlement header
```

**Paso 2 — Verificación keyless (≤15 min):**

```bash
# ¿ya indexado?
curl -s "https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?urlSubstring=idphantom.com"
# esperado: >=1 recurso

# front público
#   https://agentic.market → buscar "idphantom"
# x402list.fun (mismo pago, sin SLA de refresco publicado)
#   https://x402list.fun → buscar "idphantom"
```

## 3. Trampas ya conocidas (del runbook, no improvisar variantes)

- `extensions.bazaar` va a **nivel raíz** del 402 (no dentro de `accepts[0]`) —
  nuestro 402 ya cumple (verificado AGP-130).
- El cliente debe copiar `extensions.bazaar` al `paymentPayload` al pagar.
- La canary AGP-117 (`scripts/canary-cdp-settle.cjs`) **no sirve** para
  indexar: su envelope no lleva `resource` ni eco bazaar (es drift-vigilance).
- Recency 30 días: sin actividad el recurso cae de resultados; la estrategia
  de mantenimiento quedó en el runbook §Mantenimiento (decisión de
  SPECTER-ONE).

## 4. Fuentes

- [Coinbase — x402 Bazaar](https://coinbase-cloud.mintlify.app/x402/bazaar)
- [Agentic.Market](https://agentic.market)
- [Eco — x402 Bazaar explained (2026-11-13)](https://eco.com/support/en/articles/18428078-x402-bazaar-explained-the-discovery-layer-for-x402-services)
- [unlisted.sh/guide](https://unlisted.sh/guide) (placement de extensions)
- Runbook interno: `phantom-id/docs/distribution/2026-11-21/listings/` (AGP-137)
