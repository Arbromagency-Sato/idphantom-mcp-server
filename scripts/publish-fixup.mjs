#!/usr/bin/env node
/**
 * AGP-119 — flujo publish-time de @phantomid/mcp-server.
 *
 * Convención del monorepo: en el repo, main/types/exports apuntan a
 * `src/server.ts` porque el runtime es tsx (apps/api lo importa así y el
 * Dockerfile raíz no tiene etapa de build — nunca existiría dist/ en el
 * contenedor). El commit fff4c40 (AGP-110) apuntó esos campos a dist en el
 * repo y rompió el boot del servicio api en Render.
 *
 * Para que el paquete SÍ sea importable desde npm una vez publicado, el
 * publish-time reescribe main/types/exports a las rutas dist (tras `build`)
 * y postpublish restaura el package.json original, garantizando working
 * tree limpio.
 *
 * Uso:
 *   node scripts/publish-fixup.mjs prepublish   (lo llama prepublishOnly)
 *   node scripts/publish-fixup.mjs postpublish  (lo llama postpublish)
 */
import { readFileSync, writeFileSync, copyFileSync, unlinkSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const backupPath = pkgPath + ".publish-backup";
const mode = process.argv[2];

if (mode === "prepublish") {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  copyFileSync(pkgPath, backupPath);
  pkg.main = "dist/src/server.js";
  pkg.types = "dist/src/server.d.ts";
  pkg.exports = {
    ".": {
      types: "./dist/src/server.d.ts",
      default: "./dist/src/server.js"
    },
    "./package.json": "./package.json"
  };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  console.log("[publish-fixup] main/types/exports -> dist/ (backup: package.json.publish-backup)");
} else if (mode === "postpublish") {
  if (!existsSync(backupPath)) {
    console.error("[publish-fixup] ERROR: no existe package.json.publish-backup; nada que restaurar");
    process.exit(1);
  }
  copyFileSync(backupPath, pkgPath);
  unlinkSync(backupPath);
  console.log("[publish-fixup] package.json original restaurado (working tree limpio)");
} else {
  console.error("uso: node scripts/publish-fixup.mjs prepublish|postpublish");
  process.exit(1);
}
