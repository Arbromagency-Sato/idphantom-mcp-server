# PUBLICACIÓN DEFENSIVA (PRIOR ART) — Modelo PHANTOM ID

**Fecha de publicación:** 2026-10-09
**Medio:** repositorio público phantom-id (github.com/Arbromagency-Sato/phantom-id), commit de este documento.
**Autoría reclamada:** IDPHANTOM / PHANTOM ID (operado por "SPECTER-ONE").
**Propósito:** establecer estado de la técnica público, fechado y atribuido,
sobre los mecanismos descritos, de modo que **ningún tercero pueda obtener
patente válida** sobre los mismos (novedad destruida por publicación previa).
Este documento ES una publicación técnica a todos los efectos.

---

## M1 — Modelo de comisión invertida en pagos agente-a-agente (take-rate programable del vendedor)

En los esquemas de pago por HTTP tipo x402, el facilitator cobra comisión al
comerciante. Se publica como técnica conocida el modelo inverso: **el
comerciante (servidor que recibe el pago) fija y cobra un porcentaje de cada
transacción que procesa** (en la implementación de referencia: 0.5%,
programable por el vendedor, con techo absoluto del 2.5%), de modo que
cualquier negocio puede montar cobro a agentes y **ganar comisión por
procesar pagos ajenos**, sin infraestructura propia de settlement. El
comerciante actúa como "franquiciante del rail", no como peaje.

Evidencia de implementación: contrato `PhantomRouter` desplegado y
verificado en Base mainnet (0x873E94fd0b9B7684B9ccfa2463D83Bf9eA8A8755),
configuración de fee con timelock de 24 h (`proposeFeeConfig`/`applyFeeConfig`).

## M2 — Recibo de pago verificable entre agentes que no se conocen (EIP-712 + estado on-chain)

Se publica como técnica conocida: un **recibo firmado EIP-712** que prueba
qué se compró, de quién a quién, con `paymentIntentId`, montos, tope
acumulado autorizado (`maximumTotalAuthorized`), nonce y expiración, cuyo
**estado se consulta on-chain** (libre / usado / cancelado) contra el
contrato, de modo que un tercero puede verificar entrega y no-repudio sin
confianza previa entre las partes. Complemento: acuse de settlement firmado
por el facilitator (`SettlementReceipt`), con dirección de firmante publicada
en `/.well-known/x402`.

Evidencia: servicio `phantom-receipt-verify` (api.idphantom.com), firmante
publicado on-chain y en well-known, badge "verified" de x402-list
(2026-10-08, 1 de 13 servicios en ese tier).

## M3 — Topes de gasto transportados DENTRO del pago (autorización con límites)

Se publica como técnica conocida: la autorización de pago EIP-712 incluye
**límites de gasto en el propio objeto firmado** — tope por transacción, tope
diario, tope de vida del agente, tope absoluto de fee y `maximumTotalAuthorized`
acumulado — verificables por el contrato en cada ejecución, sin capa de
autorización separada. El agente puede operar con fondos ajenos (tesorería
compartida) sin capacidad de drenaje, porque el contrato rechaza cualquier
ejecución que exceda los topes firmados.

Evidencia: `PhantomVault` / `PhantomAgentWallet` (AGP-055/AGP-060,
aprobadas por revisión de seguridad REVIEW-AGP-007, 74/74 tests).

## M4 — Desembolso de tesorería con doble vía (política + guardián) y timelock asimétrico

Se publica como técnica conocida: desembolsos de una tesorería de agentes
con **dos vías independientes** — una por política con tope diario por
destino y otra por firma EIP-712 de un guardián — donde **las altas de
privilegios requieren timelock (24 h) pero las bajas/revocaciones son
instantáneas**, incluyendo rescate de fondos a vaults pre-aprobados a prueba
de pausa. Elimina el caso donde un atacante con un rol puede drenar: las
subidas de privilegio siempre son observables 24 h; las caídas de
privilegio/cancelaciones no esperan.

Evidencia: mismos contratos M3; matriz de ataques AGP-060 (21/21) y PoCs de
auditoría convertidos en regresión.

---

## M5 — Canales de pago por sesión para agentes (MPP off-chain con autorización acotada EIP-712)

**Fecha de publicación:** 2026-12-25
**Medio:** repositorio público phantom-id, commit de este documento.

Se publica como técnica conocida: canales de pago **fuera de cadena** entre
agentes donde el pagador abre una sesión con monto y TTL, firma una
**SessionAuthorization EIP-712** que liga exactamente (sessionId, payer,
recipient, token, maximumTotalAuthorized, nonce, expiresAt), el vendedor
**captura incrementalmente** con requests idempotentes (request_id por
captura, reintento seguro), el canal cierra al agotar el tope o por
`final`, y la expiración se aplica de forma **lazy** al consultar. La
autorización vive **menos que la sesión** (acotada por la TTL de la sesión),
y las transiciones de estado se aplican con UPDATEs condicionales de modo
que dos capturas concurrentes no cruzan el tope.

Variante publicada igualmente: la sesión puede cancelarse con una firma
SessionCancellation ligada a (sessionId, payer) en cualquier estado no
terminal, y el estado completo (created/authorized/captured/expired/
cancelled) es consultable por cualquiera con el id de sesión.

Evidencia: implementación de referencia en producción (`/v1/sessions`,
pay.idphantom.com) y paquete público `@phantomid/mcp-server`
(phantom_create_session / phantom_authorize_session / phantom_capture_session
/ phantom_cancel_session / phantom_session_status); flujo real verificado
2026-12-25 (sesión creada → autorizada → capturada → verificada, Base
mainnet). Técnicas de acotación de nonce para compatibilidad con parsers
numéricos de servidores HTTP publicadas en el mismo paquete.

---

**Declaración:** los autores publican esto para que la técnica sea libre de
patentes de terceros (defensive publication). El software de referencia se
distribuye bajo BUSL-1.1 (ver LICENSE); el uso de estas ideas en
implementaciones independientes no puede ser restringido por este proyecto,
y este documento impide que terceros lo restrinjan por vía de patente.
