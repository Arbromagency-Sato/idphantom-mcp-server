# SECURITY.md — Divulgación responsable

## Reportar una vulnerabilidad

**No abras un issue público.** Usa una de estas vías:

1. **GitHub Private Vulnerability Reporting** (preferida): en este repo →
   *Security* → *Report a vulnerability* (llega solo al mantenedor).
2. **Correo:** nexus.ops@idphantom.com con asunto `[SECURITY]`.

## Compromiso

- Acuse de recibo en **48 h**.
- Resolución o mitigación en **14 días** para severidad alta/crítica.
- Crédito público al investigador (si lo desea) tras el parche.

## Alcance

- Servidor MCP (`@phantomid/mcp-server`), API (`pay.idphantom.com`),
  verificador (`api.idphantom.com`) y contrato `PhantomRouter`
  (Base mainnet, 0x873E94fd0b9B7684B9ccfa2463D83Bf9eA8A8755).
- Fuera de alcance: denegación de servicio por volumen, phishing de marca,
  hallazgos sin impacto demostrado.

## Reglas del juego

- Solo datos propios en las pruebas; jamás fondos de terceros.
- Montos mínimos en mainnet; la red de pruebas es preferida.
- No exfiltres datos reales de usuarios: basta la prueba de concepto.

*Licencia del código: BUSL-1.1 (ver LICENSE). La seguridad no se negocia
con la licencia: los reportes de vulnerabilidad siempre son bienvenidos.*
