/**
 * AGP-146 — resource MCP `phantom://pricing`: precios y límites conocidos
 * del deployment. Todos los números salen de defaults EXISTENTES del repo
 * (no inventados); el valor VIVO siempre se puede consultar con
 * phantom_estimate_fee (fees) y con el 402 de POST /verify (precio de
 * verificación). Los límites de política documentados (50 USD/pago,
 * 500 USD/día) son policy del README del paquete — la API no los hardcodea
 * (los velocity limits AGP-139 son opt-in por cuenta).
 *
 * Fuentes de los defaults (fail-safe documentados):
 * - platform_fee: apps/api/src/config.ts → FEE_BPS=50, FEE_MIN="10000" (Base
 *   mainnet), FEE_MAX_CAP="10000000".
 * - verification_price: apps/receipt-verify/src/config.ts → PRICE_USDC="10000".
 * - registration: apps/mcp-server/src/server.ts → $2 USDC (phantom_register).
 */

export const PRICING_RESOURCE_URI = "phantom://pricing";

export interface PricingInfo {
  currency: string;
  decimals: number;
  platform_fee: {
    fee_bps: number;
    min_fee_units: string;
    max_fee_cap_units: string;
    note: string;
  };
  verification_price: {
    price_usdc_units: string;
    note: string;
  };
  registration: {
    price_usdc: string;
    note: string;
  };
  policy_limits: {
    max_per_payment_usd: string;
    max_per_day_usd: string;
    note: string;
  };
  live_values: {
    fee_estimate: string;
    verification_quote: string;
  };
}

export function pricingInfo(): PricingInfo {
  return {
    currency: "USDC",
    decimals: 6,
    platform_fee: {
      fee_bps: 50,
      min_fee_units: "10000",
      max_fee_cap_units: "10000000",
      note:
        "0.5% of the payment amount, minimum $0.01 USDC, capped at $10 USDC. " +
        "Defaults from the API config (FEE_BPS/FEE_MIN/FEE_MAX_CAP); the exact " +
        "live schedule for an amount comes from phantom_estimate_fee.",
    },
    verification_price: {
      price_usdc_units: "10000",
      note:
        "$0.01 USDC per cryptographic receipt verification of third-party receipts " +
        "(receipts of payments the caller participated in are free via verify_payment). " +
        "Default PRICE_USDC of the receipt verifier; the live price is quoted in the " +
        "HTTP 402 of POST /verify on the verifier.",
    },
    registration: {
      price_usdc: "2.00",
      note: "One-time self-serve account registration paid by the agent (phantom_register).",
    },
    policy_limits: {
      max_per_payment_usd: "50",
      max_per_day_usd: "500",
      note:
        "Documented production policy limits (package README). Not hardcoded in the API; " +
        "per-account velocity limits (AGP-139) are opt-in by the account.",
    },
    live_values: {
      fee_estimate: "phantom_estimate_fee(amount)",
      verification_quote: "HTTP 402 response of POST /verify on the receipt verifier",
    },
  };
}
