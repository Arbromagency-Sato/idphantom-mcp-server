# DISTRIBUTION — Republicación pendiente en MCP Registry oficial (0.4.0)

> **ADDENDUM 2026-12-26 (migración a org `idphantom`):** el repo se transfirió
> de la cuenta personal `Arbromagency-Sato` a la organización GitHub
> `idphantom`. A partir de esta fecha el namespace canónico es
> **`io.github.idphantom/phantom-mcp-server`** (el `server.json` y
> `package.json` de este repo ya lo reflejan). Las versiones históricas bajo
> `io.github.Arbromagency-Sato/phantom-mcp-server` quedan publicadas e
> inmutables en el registry — no se pueden mover ni borrar; simplemente dejan
> de recibir versiones nuevas. La próxima publicación (0.5.5) se hace con el
> workflow OIDC `.github/workflows/mcp-registry-publish.yml` (login GitHub
> contra la org, sin token guardado) o, en manual, con
> `mcp-publisher login github` usando una cuenta con acceso a la org
> `idphantom`. Todo lo escrito debajo de este addendum es histórico
> (2026-11-22) y se conserva como evidencia del proceso original.

- **Fecha:** 2026-11-22 (America/Guatemala) · **Agente:** DISTRIBUCIÓN (Kimi)
- **Repo:** `Arbromagency-Sato/idphantom-mcp-server` · **Rama:** `main`
- **Estado:** manifiesto bump a 0.4.0 commiteado y pusheado ✅ · **republish al registry: PENDIENTE (token expirado)** ⏸️

## 1. Contexto y verificación en vivo (2026-11-22)

- npm `@phantomid/mcp-server@0.4.0` publicado (latest) y endpoint remoto
  `https://pay.idphantom.com/mcp` reporta `serverInfo.version = 0.4.0`.
- El MCP Registry oficial **no se autoindexa desde GitHub**: cada versión se
  publica por acción explícita con el CLI `mcp-publisher` (binario oficial del
  release `modelcontextprotocol/registry`, **no** el paquete npm `mcp-publisher`,
  que es ajeno). Fuente: quickstart oficial
  <https://modelcontextprotocol.io/registry/quickstart>.
- Sonda al registry antes del bump (API keyless):

  ```bash
  curl -sS "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Arbromagency-Sato%2Fphantom-mcp-server"
  ```

  → 11 versiones publicadas; `isLatest: true` = **0.3.2** (publicada
  2026-11-08T19:37:23Z, commit 699c1cf del repo). Consistente con el contexto
  recibido.

## 2. Qué ya quedó hecho

| Paso | Estado |
|---|---|
| `server.json` en repo: `version` (raíz) y `packages[0].version` 0.3.2 → **0.4.0** | ✅ commit `0e2f4fa` |
| Push a `origin/main` (`7e87cfe..0e2f4fa`) | ✅ verificado vía API de GitHub (sha + contenido raw) |
| Validación `mcp-publisher validate server.json` | ✅ "server.json is valid" |
| `mcp-publisher publish` | ❌ **401 — JWT del registry expirado** |

## 3. Diff exacto a publicar (payload de la republicación)

El publish envía el `server.json` completo del repo (main @ `0e2f4fa`). Cambio
respecto a la versión indexada (0.3.2 → 0.4.0):

```diff
 {
   "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
   "name": "io.github.Arbromagency-Sato/phantom-mcp-server",
   "description": "PHANTOM ID MCP payment server: agent-to-agent USDC payments on Base.",
   "title": "PHANTOM ID — agent payments (USDC on Base)",
   "repository": {
     "url": "https://github.com/Arbromagency-Sato/idphantom-mcp-server",
     "source": "github"
   },
-  "version": "0.3.2",
+  "version": "0.4.0",
   "websiteUrl": "https://pay.idphantom.com",
   "packages": [
     {
       "registryType": "npm",
       "identifier": "@phantomid/mcp-server",
-      "version": "0.3.2",
+      "version": "0.4.0",
       "transport": {
         "type": "stdio"
       },
       ...
```

(Además, el manifiesto 0.3.2 ya indexado incluía el bloque `remotes` con
`https://pay.idphantom.com/mcp` — sincronizado en el commit 7e87cfe; no cambia
en este bump.)

## 4. Instrucción exacta para completar la republicación (≈2 min)

Requiere sesión interactiva del propietario de la cuenta GitHub
(`Arbromagency-Sato`) — el token guardado en `~/.mcp-publisher/token.json`
está **expirado** y el re-login es un device-code flow con navegador.

Binario ya descargado y verificado en `C:\dev\phantom\tools\mcp-publisher.exe`
(release oficial v1.8.12, verificado `--help` + `validate` 2026-11-22).

```powershell
# 1) Re-autenticar (abre device code; confirmar en el navegador con la cuenta GitHub)
C:\dev\phantom\tools\mcp-publisher.exe login github

# 2) Publicar desde la raíz del repo
cd C:\dev\phantom\idphantom-mcp-server
C:\dev\phantom\tools\mcp-publisher.exe publish
# esperado: "✓ Successfully published / ✓ Server io.github.Arbromagency-Sato/phantom-mcp-server version 0.4.0"

# 3) Verificación keyless
curl.exe -s "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Arbromagency-Sato%2Fphantom-mcp-server"
# esperado: versión 0.4.0 con isLatest=true
```

Nada de esto abre PRs en repos externos ni requiere cuenta nueva: el namespace
`io.github.*` se valida contra la sesión GitHub del paso 1.

## 5. Notas

- El `package.json` **del repo** marca 0.3.0 (lag histórico vs npm latest
  0.4.0); el registry valida contra el paquete publicado en npm, no contra el
  repo, así que no bloquea el publish. Alinear `package.json` del repo queda
  como deuda menor separada (fuera del alcance de este bump).
- Las versiones publicadas en el registry son inmutables; republicar 0.4.0 no
  modifica 0.3.2, solo mueve el flag `isLatest`.
- No se imprimió ni copió ningún secreto; el token expirado no se tocó.
