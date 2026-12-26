/**
 * AGP-134 — catálogo de MCP clients soportados por el onboarding zero-config.
 *
 * Rutas de config verificadas contra documentación de cada client
 * (fuentes en docs del benchmark OR-004 / AGP-134):
 *  - Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json (macOS),
 *    %APPDATA%\Claude\claude_desktop_config.json (Windows), ~/.config/Claude/... (Linux).
 *  - Cursor: ~/.cursor/mcp.json (global) o .cursor/mcp.json (proyecto).
 *  - Windsurf: ~/.codeium/windsurf/mcp_config.json.
 *  - Kimi Code CLI: ~/.kimi-code/mcp.json (el legado ~/.kimi/mcp.json quedó muerto
 *    con el archivo del Python CLI).
 *
 * Todas usan el mismo shape `mcpServers`; solo cambia dónde vive el archivo.
 */

export type ClientId = "claude-desktop" | "cursor" | "windsurf" | "kimi-code";
export type OsPlatform = NodeJS.Platform;

export const SERVER_KEY = "phantom-id";
export const NPM_PACKAGE = "@phantomid/mcp-server@latest";
export const REMOTE_API_URL = "https://pay.idphantom.com";
export const LOCAL_API_URL_DEFAULT = "http://localhost:7100";

export interface ClientSpec {
  id: ClientId;
  label: string;
  /** true = el client no arranca `npx` directo en Windows (spawn ENOENT);
   *  el entry debe envolverse en `cmd /c` (documentado en troubleshooting
   *  de Claude Desktop para Windows). */
  windowsCmdWrapper: boolean;
  configPath: (home: string, platform: OsPlatform, env?: NodeJS.ProcessEnv) => string;
}

export const CLIENTS: readonly ClientSpec[] = [
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    windowsCmdWrapper: true,
    configPath: (home, platform, env) => {
      if (platform === "darwin") {
        return joinPath(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      }
      if (platform === "win32") {
        const appData = (env?.APPDATA ?? joinPath(home, "AppData", "Roaming")).replace(/\\/g, "/");
        return joinPath(appData, "Claude", "claude_desktop_config.json");
      }
      const xdg = env?.XDG_CONFIG_HOME ?? joinPath(home, ".config");
      return joinPath(xdg, "Claude", "claude_desktop_config.json");
    },
  },
  {
    id: "cursor",
    label: "Cursor",
    windowsCmdWrapper: false,
    configPath: (home) => joinPath(home, ".cursor", "mcp.json"),
  },
  {
    id: "windsurf",
    label: "Windsurf",
    windowsCmdWrapper: false,
    configPath: (home) => joinPath(home, ".codeium", "windsurf", "mcp_config.json"),
  },
  {
    id: "kimi-code",
    label: "Kimi Code CLI",
    windowsCmdWrapper: false,
    configPath: (home, _platform, env) => {
      const kimiHome = env?.KIMI_CODE_HOME ?? joinPath(home, ".kimi-code");
      return joinPath(kimiHome, "mcp.json");
    },
  },
];

export function clientById(id: string): ClientSpec | undefined {
  return CLIENTS.find((c) => c.id === id);
}

/** Sep con barra de Unix: los clients aceptan forward slashes en Windows y
 *  así el JSON generado no arrastra el problema de backslashes dobles que
 *  rompe configs a mano. */
function joinPath(...parts: string[]): string {
  return parts.filter(Boolean).join("/");
}

export type EntryMode = "remote" | "local";

export interface ServerEntryOptions {
  mode: EntryMode;
  platform: OsPlatform;
  client: ClientSpec;
  /** Modo local: URL de la API propia (default LOCAL_API_URL_DEFAULT). */
  apiUrl?: string;
  /** Opcional: se guarda como PHANTOM_API_KEY en env del entry. */
  apiKey?: string;
}

/** Construye el entry `mcpServers["phantom-id"]`. Forma stdio (puente local
 *  que habla con la API remota): funciona idéntico en los 4 clients, incluido
 *  Claude Desktop, que no carga servers remotos por URL. El modo remoto no
 *  fija PHANTOM_API_URL porque ya es el default del paquete. */
export function buildServerEntry(options: ServerEntryOptions): Record<string, unknown> {
  const useCmdWrapper = options.platform === "win32" && options.client.windowsCmdWrapper;
  const command = useCmdWrapper ? "cmd" : "npx";
  const args = useCmdWrapper ? ["/c", "npx", "-y", NPM_PACKAGE] : ["-y", NPM_PACKAGE];
  const env: Record<string, string> = {};
  if (options.mode === "local") {
    env.PHANTOM_API_URL = (options.apiUrl ?? LOCAL_API_URL_DEFAULT).replace(/\/+$/, "");
  }
  if (options.apiKey) {
    env.PHANTOM_API_KEY = options.apiKey;
  }
  const entry: Record<string, unknown> = { command, args };
  if (Object.keys(env).length > 0) entry.env = env;
  return entry;
}

/** URL de la API según el modo (para health checks y mensajes). */
export function apiUrlForMode(mode: EntryMode, apiUrl?: string): string {
  return mode === "local" ? (apiUrl ?? LOCAL_API_URL_DEFAULT).replace(/\/+$/, "") : REMOTE_API_URL;
}
