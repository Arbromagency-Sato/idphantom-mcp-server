/**
 * AGP-134 — `npx @phantomid/mcp-server doctor`: validación del onboarding.
 *
 * Chequea, por cada MCP client soportado:
 *  1. existe el archivo de config,
 *  2. es JSON válido,
 *  3. contiene el entry mcpServers["phantom-id"],
 *  4. el entry tiene forma sana (stdio con -y / url https, env sin http remoto,
 *     wrapper cmd /c en Windows para Claude Desktop),
 * y opcionalmente (sin --offline) la conectividad al endpoint remoto:
 *  5. GET  {api}/health          -> 200
 *  6. POST {api}/mcp initialize  -> JSON-RPC con serverInfo
 *
 * Fail-closed: sin red, sin archivo o con respuesta inesperada, el chequeo
 * FALLA y sugiere el arreglo concreto. Nunca lanza excepciones al caller por
 * fallos de chequeo; solo por uso inválido de flags. No toca dinero: las
 * únicas llamadas de red son el GET de health y el MCP initialize público.
 */
import {
  CLIENTS,
  REMOTE_API_URL,
  SERVER_KEY,
  type ClientSpec,
  type OsPlatform,
} from "./clients";
import { parseFlags } from "../config";
import { collectRepeatedFlag } from "./init";

export type FindingSeverity = "pass" | "warn" | "fail";

export interface Finding {
  severity: FindingSeverity;
  check: string;
  client?: string;
  message: string;
  fix?: string;
}

export interface DoctorIO {
  home: string;
  platform: OsPlatform;
  env: NodeJS.ProcessEnv;
  stdout: Pick<NodeJS.WriteStream, "write">;
  isTTY: boolean;
  readFile: (path: string) => string | undefined;
  pathExists: (path: string) => boolean;
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; statusText?: string; text(): Promise<string> }>;
  now?: () => number;
}

export interface DoctorResult {
  findings: Finding[];
  ok: boolean;
}

const MCP_PROTOCOL_VERSION = "2025-03-26";

export function doctorUsage(): string {
  return [
    "Usage: phantom-mcp-server doctor [--client <id|all>] [--offline] [--api-url <url>] [--timeout-ms <n>]",
    "",
    "Valida la configuración de PHANTOM ID en tus MCP clients y la conectividad",
    "al endpoint remoto (GET /health + MCP initialize). Fail-closed: lo que no",
    "se puede verificar se reporta como fallo, nunca como OK.",
    "",
  ].join("\n");
}

export async function runDoctor(options: { argv: string[]; io: DoctorIO }): Promise<DoctorResult> {
  const { argv, io } = options;
  const flags = parseFlags(argv);
  if (flags.help || flags.h) {
    io.stdout.write(doctorUsage());
    return { findings: [], ok: true };
  }

  const requested = collectRepeatedFlag(argv, "client");
  const targets: ClientSpec[] =
    requested.length === 0 || requested.includes("all")
      ? [...CLIENTS]
      : requested.map((id) => {
          const spec = CLIENTS.find((c) => c.id === id);
          if (!spec) throw new Error(`unknown client "${id}"; expected one of: ${CLIENTS.map((c) => c.id).join(", ")}, all`);
          return spec;
        });

  const offline = Boolean(flags.offline);
  const timeoutMs = readPositiveFlag(flags, "timeout-ms", 5_000);
  const apiUrl = (typeof flags["api-url"] === "string" ? flags["api-url"] : REMOTE_API_URL).replace(/\/+$/, "");

  const findings: Finding[] = [];
  for (const client of targets) {
    findings.push(...checkClientConfig(client, io));
  }
  if (!offline) {
    findings.push(...(await checkConnectivity(apiUrl, io, timeoutMs)));
  } else {
    findings.push({ severity: "warn", check: "network", message: "--offline: connectivity checks skipped" });
  }

  for (const finding of findings) {
    const icon = finding.severity === "pass" ? "ok " : finding.severity === "warn" ? "warn" : "FAIL";
    const scope = finding.client ? ` [${finding.client}]` : "";
    io.stdout.write(` ${icon} ${finding.check}${scope} ${finding.message}\n`);
    if (finding.fix) io.stdout.write(`      fix: ${finding.fix}\n`);
  }
  const fails = findings.filter((f) => f.severity === "fail").length;
  const warns = findings.filter((f) => f.severity === "warn").length;
  io.stdout.write(`\ndoctor: ${fails === 0 ? "PASS" : "FAIL"} (${findings.filter((f) => f.severity === "pass").length} ok, ${warns} warn, ${fails} fail)\n`);
  return { findings, ok: fails === 0 };
}

/** Chequeos de config de un client. Puro respecto a red. */
export function checkClientConfig(client: ClientSpec, io: Pick<DoctorIO, "home" | "platform" | "env" | "readFile" | "pathExists">): Finding[] {
  const path = client.configPath(io.home, io.platform, io.env);
  const fixInit = `run: npx @phantomid/mcp-server init --client ${client.id} --yes`;
  const exists = io.pathExists(path);
  if (!exists) {
    return [{ severity: "fail", check: "config-exists", client: client.id, message: `no config file at ${path}`, fix: fixInit }];
  }
  let raw: string;
  try {
    const read = io.readFile(path);
    if (read === undefined) {
      return [{ severity: "fail", check: "config-exists", client: client.id, message: `config file unreadable at ${path}`, fix: fixInit }];
    }
    raw = read;
  } catch {
    return [{ severity: "fail", check: "config-exists", client: client.id, message: `config file unreadable at ${path}`, fix: fixInit }];
  }
  if (raw.trim().length === 0) {
    return [{ severity: "fail", check: "config-json", client: client.id, message: `config file is empty (${path})`, fix: fixInit }];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return [{
      severity: "fail",
      check: "config-json",
      client: client.id,
      message: `invalid JSON at ${path} (${e instanceof Error ? e.message : String(e)})`,
      fix: `fix the JSON by hand or restore the backup: ${path}.bak`,
    }];
  }
  const root = parsed as Record<string, unknown>;
  const servers = root?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return [{ severity: "fail", check: "entry-present", client: client.id, message: `no "mcpServers" object in ${path}`, fix: fixInit }];
  }
  const entry = (servers as Record<string, unknown>)[SERVER_KEY];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return [{ severity: "fail", check: "entry-present", client: client.id, message: `mcpServers["${SERVER_KEY}"] missing in ${path}`, fix: fixInit }];
  }
  return checkEntryShape(client, entry as Record<string, unknown>);
}

function checkEntryShape(client: ClientSpec, entry: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [];
  const fixInit = `run: npx @phantomid/mcp-server init --client ${client.id} --yes`;
  const url = typeof entry.url === "string" ? entry.url : undefined;
  const command = typeof entry.command === "string" ? entry.command : undefined;
  if (!url && !command) {
    findings.push({ severity: "fail", check: "entry-shape", client: client.id, message: `entry has neither "command" (stdio) nor "url" (remote)`, fix: fixInit });
    return findings;
  }
  if (url) {
    if (!/^https:\/\//i.test(url)) {
      findings.push({ severity: "fail", check: "entry-shape", client: client.id, message: `remote url "${url}" is not https`, fix: fixInit });
    } else if (!url.includes("/mcp")) {
      findings.push({ severity: "warn", check: "entry-shape", client: client.id, message: `remote url "${url}" does not look like an MCP endpoint (/mcp)` });
    } else {
      findings.push({ severity: "pass", check: "entry-shape", client: client.id, message: `remote url ${url}` });
    }
    return findings;
  }
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  if (command === "npx" || command === "cmd") {
    const joined = [command, ...args].join(" ");
    if (!joined.includes("@phantomid/mcp-server")) {
      findings.push({ severity: "fail", check: "entry-shape", client: client.id, message: `entry command does not reference @phantomid/mcp-server: "${joined}"`, fix: fixInit });
      return findings;
    }
    if (command === "npx" && !args.includes("-y")) {
      findings.push({ severity: "warn", check: "entry-shape", client: client.id, message: `"npx" without "-y": the client hangs on the install prompt`, fix: fixInit });
    }
    findings.push({ severity: "pass", check: "entry-shape", client: client.id, message: `stdio entry: ${joined}` });
  } else {
    findings.push({ severity: "warn", check: "entry-shape", client: client.id, message: `unusual command "${command}" (expected npx or cmd)` });
  }
  if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
    const env = entry.env as Record<string, unknown>;
    const apiUrl = typeof env.PHANTOM_API_URL === "string" ? env.PHANTOM_API_URL : undefined;
    if (apiUrl && /^http:\/\//i.test(apiUrl)) {
      try {
        const hostname = new URL(apiUrl).hostname.toLowerCase();
        if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1" && hostname !== "[::1]") {
          findings.push({ severity: "fail", check: "entry-env", client: client.id, message: `PHANTOM_API_URL "${apiUrl}" is insecure http on a remote host; the server refuses to boot with it`, fix: "use https:// or a localhost URL" });
        }
      } catch {
        findings.push({ severity: "fail", check: "entry-env", client: client.id, message: `PHANTOM_API_URL "${apiUrl}" is not a valid URL`, fix: fixInit });
      }
    }
    if (env.PHANTOM_PAYER_PRIVATE_KEY || env.PHANTOM_FUNDER_PRIVATE_KEY) {
      findings.push({ severity: "warn", check: "entry-env", client: client.id, message: "entry carries a private key in client config; prefer keeping it in your shell environment" });
    }
  }
  return findings;
}

/** Conectividad: GET /health + MCP initialize. Fail-closed. */
export async function checkConnectivity(
  apiUrl: string,
  io: Pick<DoctorIO, "fetchImpl">,
  timeoutMs: number,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });

  // 1) GET /health
  try {
    const res = await withTimeout(io.fetchImpl(`${apiUrl}/health`));
    if (res.ok && res.status === 200) {
      findings.push({ severity: "pass", check: "health", message: `GET ${apiUrl}/health -> 200` });
    } else {
      findings.push({ severity: "fail", check: "health", message: `GET ${apiUrl}/health -> ${res.status} ${res.statusText ?? ""}`.trim(), fix: `check the API URL or service status` });
    }
  } catch (e) {
    findings.push({ severity: "fail", check: "health", message: `GET ${apiUrl}/health unreachable (${e instanceof Error ? e.message : String(e)})`, fix: "check network/DNS, or run with --offline to skip connectivity" });
  }

  // 2) MCP initialize (público; no requiere API key)
  try {
    const res = await withTimeout(
      io.fetchImpl(`${apiUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "phantom-doctor", version: "0.4.0" },
          },
        }),
      }),
    );
    const body = await res.text();
    if (res.ok && /"result"|serverInfo|protocolVersion/i.test(body)) {
      findings.push({ severity: "pass", check: "mcp-initialize", message: `POST ${apiUrl}/mcp initialize -> ${res.status} (MCP handshake OK)` });
    } else {
      findings.push({ severity: "fail", check: "mcp-initialize", message: `POST ${apiUrl}/mcp initialize -> ${res.status}; unexpected body`, fix: "verify the /mcp endpoint is the Streamable HTTP MCP server" });
    }
  } catch (e) {
    findings.push({ severity: "fail", check: "mcp-initialize", message: `POST ${apiUrl}/mcp unreachable (${e instanceof Error ? e.message : String(e)})`, fix: "check network/DNS, or run with --offline to skip connectivity" });
  }
  return findings;
}

function readPositiveFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const value = flags[key];
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${key} must be a positive number`);
  return parsed;
}
