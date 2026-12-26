/**
 * AGP-171 H-7 — Regresión: Set de cuentas vistas del funnel con techo LRU.
 *
 * Antes: `seenAccounts` en apps/mcp-server/src/funnel.ts crecía por proceso
 * sin límite. Ahora tiene tope (FUNNEL_SEEN_MAX, default 10k; parametrizable
 * en createFunnel para tests). Evicción LRU: la cuenta vista hace más tiempo
 * sale primero; al re-ver una cuenta su recencia se refresca (delete+add, el
 * Set no reordena con add() de clave existente).
 */
import { describe, expect, it } from "vitest";
import { createFunnel, FUNNEL_SEEN_MAX, type FunnelEvent } from "../src/funnel";

function collect() {
  const lines: { event: FunnelEvent; accountHint?: string }[] = [];
  const sink = (line: string) => {
    const parsed = JSON.parse(line.replace(/^\[funnel\] /, "")) as { event: FunnelEvent; accountHint?: string };
    lines.push(parsed);
  };
  return { lines, sink };
}

describe("AGP-171 H-7: funnel Set acotado (LRU)", () => {
  it("el default exportado es 10k (tope de producción documentado)", () => {
    expect(FUNNEL_SEEN_MAX).toBe(10_000);
  });

  it("primera vez = first_pay, repetida = repeat (comportamiento intacto)", () => {
    const { lines, sink } = collect();
    const funnel = createFunnel("external", sink);
    funnel.trackPay("acct-1");
    funnel.trackPay("acct-1");
    funnel.trackPay("acct-2");
    expect(lines.map((l) => l.event)).toEqual(["first_pay", "repeat", "first_pay"]);
  });

  it("al llegar al tope evicta la cuenta MÁS ANTIGUA (LRU): su próximo pago vuelve a first_pay", () => {
    const { lines, sink } = collect();
    const funnel = createFunnel("external", sink, () => new Date(), 3);
    funnel.trackPay("a");
    funnel.trackPay("b");
    funnel.trackPay("c");
    funnel.trackPay("d"); // tope 3: evicta "a" (la más antigua)
    expect(lines.map((l) => l.event)).toEqual(["first_pay", "first_pay", "first_pay", "first_pay"]);
    funnel.trackPay("a"); // re-ingresa: fue evictada
    expect(lines.at(-1)?.event).toBe("first_pay");
    funnel.trackPay("c"); // sigue viva: repeat
    expect(lines.at(-1)?.event).toBe("repeat");
  });

  it("re-ver una cuenta refresca su recencia (no es víctima de la próxima evicción)", () => {
    const { lines, sink } = collect();
    const funnel = createFunnel("external", sink, () => new Date(), 3);
    funnel.trackPay("a");
    funnel.trackPay("b");
    funnel.trackPay("a"); // refresh: orden LRU pasa a (b, a)
    funnel.trackPay("c"); // (b, a, c)
    funnel.trackPay("d"); // tope: evicta "b" (la más antigua) → (a, c, d)
    funnel.trackPay("a"); // sobrevivió, y su refresh la deja como la más reciente
    expect(lines.at(-1)?.event).toBe("repeat");
    funnel.trackPay("b"); // evictada → first_pay
    expect(lines.at(-1)?.event).toBe("first_pay");
    funnel.trackPay("a"); // sigue viva tras re-ingresar b → repeat
    expect(lines.at(-1)?.event).toBe("repeat");
  });

  it("hint vacío se normaliza a 'anonymous' y también participa del tope", () => {
    const { lines, sink } = collect();
    const funnel = createFunnel("internal", sink, () => new Date(), 1);
    funnel.trackPay("");
    funnel.trackPay(""); // repeat: misma clave "anonymous"
    funnel.trackPay("x"); // tope 1: evicta "anonymous"
    funnel.trackPay(""); // evictada → first_pay de nuevo
    expect(lines.map((l) => l.event)).toEqual(["first_pay", "repeat", "first_pay", "first_pay"]);
  });

  it("con tope N y N inserciones, la cuenta más antigua sigue viva; la N+1 evicta a la MÁS ANTIGUA del momento", () => {
    const { lines, sink } = collect();
    const funnel = createFunnel("external", sink, () => new Date(), 100);
    for (let i = 0; i < 100; i++) funnel.trackPay(`acct-${i}`);
    funnel.trackPay("acct-0"); // exactamente en el tope: la más antigua aún vive
    expect(lines.at(-1)?.event).toBe("repeat");
    // El refresh de acct-0 la movió a "más reciente": el orden LRU pasa a
    // (acct-1 … acct-99, acct-0). La inserción N+1 evicta a acct-1, no a acct-0.
    funnel.trackPay("acct-100"); // inserción N+1 → evicta acct-1 (la más antigua ahora)
    funnel.trackPay("acct-0"); // sobrevivió al refresh → repeat
    expect(lines.at(-1)?.event).toBe("repeat");
    funnel.trackPay("acct-1"); // evictada → first_pay de nuevo
    expect(lines.at(-1)?.event).toBe("first_pay");
  });
});
