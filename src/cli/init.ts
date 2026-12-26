/**
 * AGP-134 — `npx @phantomid/mcp-server init`: wizard de onboarding zero-config.
 *
 * Genera/mergea el entry `mcpServers["phantom-id"]` en el config de cada MCP
 * client soportado (Claude Desktop, Cursor, Windsurf, Kimi Code CLI),
 * detectando OS y rutas reales. Todo el IO se inyecta: los tests corren con
 * un fs simulado y sin red (ver test/cli-init.test.ts).
 *
 * Convive con el init legacy de registro (AGP-021): el dispatch en
 * src/index.ts manda al wizard solo cuando no hay contexto de registro
 * (PHANTOM_ROUTER_ADDRESS/PHANTOM_PAYER_PRIVATE_KEY o --router-address), y
 * `init --register ...` / `phantom-mcp-server register ...` fuerzan el
 * flujo legacy explicitamente.
 */
import {
  buildServerEntry,
  clientById,
  CLIENTS,
  LOCAL_API_URL_DEFAULT,
  SERVER_KEY,
  type ClientId,
  type ClientSpec,
  type EntryMode,
  type OsPlatform,
} from "./clients";
import { parseFlags } from "../config";

export interface InitIO {
  home: string;
  platform: OsPlatform;
  env: NodeJS.ProcessEnv;
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  isTTY: boolean;
  /** Devuelve undefined si el archivo no existe; lanza si hay otro error. */
  readFile: (path: string) => string | undefined;
  writeFile: (path: string, content: string) => void;
  mkdirp: (dir: string) => void;
  copyFile: (src: string, dest: string) => void;
  pathExists: (path: string) => boolean;
  prompt: (question: string) => Promise<string>;
  now?: () => number;
}

export interface WizardResult {
  written: { client: ClientId; path: string; backup?: string }[];
  printed?: boolean;
}

export function initWizardUsage(): string {
  return [
    "Usage: phantom-mcp-server init [--client <id|all>] [--mode remote|local]",
    "                               [--api-url <url>] [--api-key <key>] [--yes] [--print] [--force-wizard]",
    "",
    "Onboarding zero-config (AGP-134): escribe el entry de PHANTOM ID en el",
    "config de tu MCP client. Sin flags, lanza el wizard interactivo.",
    "",
    "Options:",
    "  --client <id>     claude-desktop | cursor | windsurf | kimi-code | all (repetible; default: todos los detectados, o claude-desktop)",
    "  --mode <mode>     remote (default, https://pay.idphantom.com) | local (API propia)",
    "  --api-url <url>   URL de la API en modo local (default " + LOCAL_API_URL_DEFAULT + ")",
    "  --api-key <key>   PHANTOM_API_KEY opcional; se guarda en el env del entry",
    "  --yes             sin preguntar; defaults para todo",
    "  --print           no escribe archivos; imprime el JSON generado",
    "  --force-wizard    fuerza el wizard aunque exista contexto de registro (init legacy)",
    "",
    "Clients soportados y archivos de config:",
    ...CLIENTS.map((c) => `  ${c.id.padEnd(14)} ${c.configPath("<home>", process.platform)}`),
    "",
    "Nota: `init --register ...` (o el subcomando `register`) sigue siendo el",
    "flujo de alta de agente con pago (AGP-021).",
    "",
  ].join("\n");
}

/** Merge puro: dado el contenido actual (o undefined) y el entry, produce el
 *  nuevo contenido del archivo de config. No toca otros servers ni otras
 *  claves de primer nivel. */
export function mergeServerEntry(
  existing: string | undefined,
  entry: Record<string, unknown>,
): { text: string; backupWorthy: boolean; warning?: string } {
  let base: Record<string, unknown> = {};
  let backupWorthy = false;
  let warning: string | undefined;
  if (existing !== undefined && existing.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      } else {
        backupWorthy = true;
        warning = "config existente no es un objeto JSON; se conserva copia .bak y se reemplaza";
      }
    } catch {
      backupWorthy = true;
      warning = "invalid JSON in existing config; keeping a .bak copy and replacing it";
    }
  }
  const mcpServers =
    base.mcpServers && typeof base.mcpServers === "object" && !Array.isArray(base.mcpServers)
      ? (base.mcpServers as Record<string, unknown>)
      : {};
  mcpServers[SERVER_KEY] = entry;
  base.mcpServers = mcpServers;
  return { text: `${JSON.stringify(base, null, 2)}\n`, backupWorthy, warning };
}

export async function runInitWizard(options: { argv: string[]; io: InitIO }): Promise<WizardResult> {
  const { argv, io } = options;
  const flags = parseFlags(argv);
  const out = io.stdout;

  if (flags.help || flags.h) {
    out.write(initWizardUsage());
    return { written: [] };
  }

  const clients = await resolveTargets(argv, flags, io);
  if (clients.length === 0) {
    throw new Error(`no MCP client selected; use --client with one of: ${CLIENTS.map((c) => c.id).join(", ")}, all`);
  }

  const mode = await resolveMode(flags, io);
  const apiUrl = mode === "local" ? await resolveLocalApiUrl(flags, io) : undefined;
  const apiKey = await resolveApiKey(flags, io);

  if (flags.print) {
    out.write(`${JSON.stringify(buildSnippet(clients, { mode, platform: io.platform, apiUrl, apiKey }), null, 2)}\n`);
    return { written: [], printed: true };
  }

  if (!io.isTTY && !flags.yes) {
    // Fail-useful: sin TTY y sin --yes no escribimos archivos a ciegas;
    // mostramos el snippet y el comando exacto para aplicarlo.
    out.write("Non-interactive shell: no files written. Generated config:\n\n");
    out.write(`${JSON.stringify(buildSnippet(clients, { mode, platform: io.platform, apiUrl, apiKey }), null, 2)}\n\n`);
    out.write(`Apply with: npx @phantomid/mcp-server init --client ${flags.client ?? "all"} --mode ${mode}${apiKey ? " --api-key <key>" : ""} --yes\n`);
    return { written: [], printed: true };
  }

  const written: WizardResult["written"] = [];
  for (const client of clients) {
    const path = client.configPath(io.home, io.platform, io.env);
    const existing = safeRead(io, path);
    const entry = buildServerEntry({ mode, platform: io.platform, client, apiUrl, apiKey });
    const merged = mergeServerEntry(existing, entry);
    let backup: string | undefined;
    if (merged.backupWorthy && existing !== undefined) {
      backup = `${path}.bak`;
      io.copyFile(path, backup);
    }
    io.mkdirp(dirname(path));
    io.writeFile(path, merged.text);
    if (merged.warning) io.stderr.write(`[init] warning (${client.id}): ${merged.warning}\n`);
    written.push({ client: client.id, path, ...(backup ? { backup } : {}) });
    out.write(`[init] ${client.label}: wrote ${SERVER_KEY} -> ${path}${backup ? ` (backup: ${backup})` : ""}\n`);
  }

  out.write(`\nDone. Restart your MCP client to load ${SERVER_KEY}. Verify with: npx @phantomid/mcp-server doctor\n`);
  if (!apiKey) {
    out.write(`No API key set: register your agent first (${SERVER_KEY} answers with instructions) or re-run with --api-key.\n`);
  }
  return { written };
}

/** Snippet por client para --print / salida no interactiva. */
export function buildSnippet(
  clients: ClientSpec[],
  opts: { mode: EntryMode; platform: OsPlatform; apiUrl?: string; apiKey?: string },
): Record<string, unknown> {
  const snippet: Record<string, unknown> = {};
  for (const client of clients) {
    snippet[client.id] = {
      path: client.configPath("<home>", opts.platform),
      config: {
        mcpServers: {
          [SERVER_KEY]: buildServerEntry({ mode: opts.mode, platform: opts.platform, client, apiUrl: opts.apiUrl, apiKey: opts.apiKey }),
        },
      },
    };
  }
  return snippet;
}

async function resolveTargets(argv: string[], flags: Record<string, string | boolean>, io: InitIO): Promise<ClientSpec[]> {
  const requested = collectRepeatedFlag(argv, "client");
  if (requested.length === 0) {
    const single = collectFlagValues(flags, "client");
    if (single.length > 0) single.forEach((v) => requested.push(v));
  }
  if (requested.length > 0) {
    if (requested.includes("all")) return [...CLIENTS];
    const targets: ClientSpec[] = [];
    for (const id of requested) {
      const spec = clientById(id);
      if (!spec) throw new Error(`unknown client "${id}"; expected one of: ${CLIENTS.map((c) => c.id).join(", ")}, all`);
      targets.push(spec);
    }
    return targets;
  }
  if (!io.isTTY || flags.yes) {
    const detected = CLIENTS.filter((c) => io.pathExists(c.configPath(io.home, io.platform, io.env)));
    return detected.length > 0 ? detected : [clientById("claude-desktop") as ClientSpec];
  }
  // Wizard interactivo: ofrece los detectados primero, default = todos ellos
  // (o claude-desktop si no se detecta ninguno).
  const detected = CLIENTS.filter((c) => io.pathExists(c.configPath(io.home, io.platform, io.env)));
  const defaultIds = detected.length > 0 ? detected.map((c) => c.id) : ["claude-desktop"];
  const menu = CLIENTS.map((c, i) => `  ${i + 1}) ${c.label}${detected.includes(c) ? " (detected)" : ""}`).join("\n");
  const answer = (
    await io.prompt(
      `MCP client(s) to configure:\n${menu}\n  a) all\nChoice [${defaultIds.join(", ")}]: `,
    )
  ).trim().toLowerCase();
  if (answer.length === 0) return defaultIds.map((id) => clientById(id) as ClientSpec);
  if (answer === "a" || answer === "all") return [...CLIENTS];
  const byNumber = CLIENTS[Number(answer) - 1];
  if (byNumber) return [byNumber];
  const picked = CLIENTS.find((c) => c.id === answer);
  if (picked) return [picked];
  throw new Error(`unrecognized choice "${answer}"`);
}

async function resolveMode(flags: Record<string, string | boolean>, io: InitIO): Promise<EntryMode> {
  const raw = typeof flags.mode === "string" ? flags.mode : undefined;
  if (raw === "remote" || raw === "local") return raw;
  if (raw !== undefined) throw new Error(`--mode must be "remote" or "local" (got "${raw}")`);
  if (flags.yes || !io.isTTY) return "remote";
  const answer = (await io.prompt(`Mode: [r]emote ${REMOTE_LABEL} (default) or [l]ocal API? `)).trim().toLowerCase();
  return answer.startsWith("l") ? "local" : "remote";
}

const REMOTE_LABEL = "(https://pay.idphantom.com)";

async function resolveLocalApiUrl(flags: Record<string, string | boolean>, io: InitIO): Promise<string> {
  let url = typeof flags["api-url"] === "string" ? flags["api-url"] : undefined;
  if (!url && !flags.yes && io.isTTY) {
    const answer = (await io.prompt(`Local API URL [${LOCAL_API_URL_DEFAULT}]: `)).trim();
    url = answer.length > 0 ? answer : undefined;
  }
  const resolved = (url ?? LOCAL_API_URL_DEFAULT).replace(/\/+$/, "");
  if (/^http:\/\//i.test(resolved)) {
    const hostname = new URL(resolved).hostname.toLowerCase();
    if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1" && hostname !== "[::1]") {
      throw new Error(`refusing insecure local API URL "${resolved}": plain http is only allowed for localhost/127.0.0.1 (same policy as the server config)`);
    }
  } else if (!/^https:\/\//i.test(resolved)) {
    throw new Error(`--api-url must be an http(s) URL (got "${resolved}")`);
  }
  return resolved;
}

async function resolveApiKey(flags: Record<string, string | boolean>, io: InitIO): Promise<string | undefined> {
  if (typeof flags["api-key"] === "string") return flags["api-key"];
  if (flags.yes || !io.isTTY) return undefined;
  const answer = (await io.prompt("PHANTOM_API_KEY (optional, press Enter to skip): ")).trim();
  return answer.length > 0 ? answer : undefined;
}

/** Colecciona valores de un flag repetible/coma desde el argv crudo.
 *  parseFlags solo conserva la última aparición; para `--client a --client b`
 *  hay que mirar la lista original. Soporta `--client a`, `--client=a` y
 *  `--client a,b`. */
export function collectRepeatedFlag(argv: string[], key: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === `--${key}`) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        values.push(...next.split(",").map((v) => v.trim()).filter(Boolean));
        i++;
      }
      continue;
    }
    if (raw.startsWith(`--${key}=`)) {
      values.push(...raw.slice(key.length + 3).split(",").map((v) => v.trim()).filter(Boolean));
    }
  }
  return values;
}

function collectFlagValues(flags: Record<string, string | boolean>, key: string): string[] {
  const value = flags[key];
  if (typeof value === "string") return value.split(",").map((v) => v.trim()).filter(Boolean);
  return [];
}

function safeRead(io: InitIO, path: string): string | undefined {
  try {
    return io.readFile(path);
  } catch {
    return undefined;
  }
}

function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : ".";
}
