#!/usr/bin/env node
import { createMcpHandler, type JsonRpcRequest } from "./server";
import { parseFlags, resolveCliConfig } from "./config";
import { createFunnel } from "./funnel";

const argv = process.argv.slice(2);
const subcommand = argv[0];

// AGP-134: subcomandos CLI del onboarding zero-config. `init` es el wizard
// de config UNLESS hay contexto del flujo legacy de registro (AGP-021:
// env PHANTOM_ROUTER_ADDRESS + PHANTOM_PAYER_PRIVATE_KEY, o flags de registro,
// o --register explicito); en ese caso se preserva el comportamiento previo.
// `register` es el alias explicito del flujo legacy y `doctor` valida todo.
// AEGIS (revision tramo nocturno, 2026-11-22, Medium): `init` con contexto
// legacy dispara un ALTA PAGADA sin que el usuario lo pidiera — avisar antes.
if (subcommand === "init" && isRegisterContext(argv)) {
  process.stderr.write(
    "[phantom-mcp-server] contexto de registro detectado (env/flags AGP-021): " +
    "`init` ejecutara el flujo de alta pagada. Si querias el wizard de config, " +
    "usa: npx @phantomid/mcp-server init --force-wizard\n"
  );
}
if (subcommand === "init" && !isRegisterContext(argv)) {
  import("./cli/index").then(({ dispatchCli }) => dispatchCli(argv)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`phantom-mcp-server init failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
} else if (subcommand === "doctor") {
  import("./cli/index").then(({ dispatchCli }) => dispatchCli(argv)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`phantom-mcp-server doctor failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
} else if (subcommand === "register" || subcommand === "init") {
  const registerArgv = subcommand === "register" ? argv.slice(1) : argv.slice(1).filter((a) => a !== "--register");
  import("./init").then(({ runInit }) => runInit({ argv: registerArgv })).catch((err) => {
    process.stderr.write(`phantom-mcp-server register failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
} else {
  const config = resolveCliConfig(argv);
  // AGP-100 F1.4: evento install del funnel (taggeado por PHANTOM_FUNNEL_SOURCE).
  createFunnel(config.funnelSource ?? "external").emit("install", { api_url: config.apiUrl });
  const handle = createMcpHandler({
    apiBaseUrl: config.apiUrl,
    apiKey: config.apiKey,
    payerPrivateKey: config.payerPrivateKey,
    funderPrivateKey: config.funderPrivateKey,
    identityPrivateKey: config.identityPrivateKey,
    routerAddress: config.routerAddress,
    chainId: config.chainId,
    assetContract: config.assetContract,
    funnelSource: config.funnelSource,
    httpTimeoutMs: config.httpTimeoutMs,
    receiptVerifierUrl: config.receiptVerifierUrl,
  });

  let buffer = "";

  process.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    void drain();
  });

  process.stdin.on("error", (err) => {
    process.stderr.write(`stdin error: ${err.message}\n`);
  });

  async function drain(): Promise<void> {
    while (true) {
      const lineEnd = buffer.indexOf("\n");
      if (lineEnd === -1) return;
      const line = buffer.slice(0, lineEnd).replace(/\r$/, "");
      buffer = buffer.slice(lineEnd + 1);
      if (!line.trim()) continue;
      try {
        const response = await handle(JSON.parse(line) as JsonRpcRequest);
        if (response) writeMessage(JSON.stringify(response));
      } catch (e) {
        const parseError = e instanceof SyntaxError;
        writeMessage(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: parseError ? -32700 : -32603,
            message: parseError ? "Parse error" : e instanceof Error ? e.message : String(e),
          },
        }));
      }
    }
  }

  function writeMessage(body: string): void {
    process.stdout.write(`${body}\n`);
  }
}

/** AGP-134: contexto del flujo legacy de registro (AGP-021). Con estos
 *  flags/env, `init` conserva su significado original (alta pagada del
 *  agente); sin ellos, `init` es el wizard de onboarding zero-config.
 *  `init --force-wizard` permite el wizard incluso con el env presente. */
function isRegisterContext(argv: string[]): boolean {
  const rest = argv.slice(1);
  if (rest.includes("--force-wizard")) return false;
  if (rest.includes("--register")) return true;
  const flags = parseFlags(rest);
  if (typeof flags["router-address"] === "string") return true;
  if (typeof flags["name"] === "string" || typeof flags["timeout-ms"] === "string" || typeof flags["poll-interval-ms"] === "string") return true;
  return Boolean(process.env.PHANTOM_ROUTER_ADDRESS && process.env.PHANTOM_PAYER_PRIVATE_KEY);
}
