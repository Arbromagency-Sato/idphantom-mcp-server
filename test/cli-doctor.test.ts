import { describe, expect, it } from "vitest";
import { runDoctor, type DoctorIO } from "../src/cli/doctor";
import { runInitWizard } from "../src/cli/init";
import { SERVER_KEY } from "../src/cli/clients";

function fakeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    files,
    io: (
      home: string,
      platform: NodeJS.Platform,
      fetchImpl: DoctorIO["fetchImpl"],
      env: NodeJS.ProcessEnv = {},
    ): DoctorIO => ({
      home,
      platform,
      env,
      stdout: { write: () => true },
      isTTY: false,
      readFile: (path) => (files.has(path) ? files.get(path) : undefined),
      pathExists: (path) => files.has(path),
      fetchImpl,
    }),
  };
}

const STDIO_ENTRY = {
  mcpServers: {
    [SERVER_KEY]: { command: "npx", args: ["-y", "@phantomid/mcp-server@latest"] },
  },
};

function okFetch(): DoctorIO["fetchImpl"] {
  return async (url: string) => {
    if (url.endsWith("/health")) return { ok: true, status: 200, text: async () => '{"status":"ok"}' };
    if (url.endsWith("/mcp")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", serverInfo: { name: "phantom", version: "0.4.0" }, capabilities: {} } }),
      };
    }
    return { ok: false, status: 404, statusText: "Not Found", text: async () => "{}" };
  };
}

const HOME = "/Users/dev";
const CURSOR_CFG = `${HOME}/.cursor/mcp.json`;

/** Escribe configs válidas para los 4 clients usando el propio wizard. */
async function seedAllClients(files: Map<string, string>, platform: NodeJS.Platform = "darwin") {
  const stdout = { write: () => true };
  const io = {
    home: HOME,
    platform,
    env: {},
    stdout,
    stderr: stdout,
    isTTY: false,
    readFile: (p: string) => (files.has(p) ? files.get(p) : undefined),
    writeFile: (p: string, c: string) => {
      files.set(p, c);
    },
    mkdirp: () => undefined,
    copyFile: () => undefined,
    pathExists: (p: string) => files.has(p),
    prompt: () => Promise.reject(new Error("no prompt")),
  };
  await runInitWizard({ argv: ["--client", "all", "--yes"], io });
}

describe("runDoctor", () => {
  it("passes when all clients are configured and the endpoint responds", async () => {
    const fs = fakeFs();
    await seedAllClients(fs.files);
    const io = fs.io(HOME, "darwin", okFetch());
    const result = await runDoctor({ argv: [], io });
    expect(result.ok).toBe(true);
    const checks = result.findings.map((f) => f.check);
    expect(checks).toContain("health");
    expect(checks).toContain("mcp-initialize");
    expect(result.findings.every((f) => f.severity === "pass")).toBe(true);
  });

  it("fails closed when a client config is missing, with a concrete fix", async () => {
    const fs = fakeFs({ [CURSOR_CFG]: JSON.stringify(STDIO_ENTRY) });
    const io = fs.io(HOME, "darwin", okFetch());
    const result = await runDoctor({ argv: [], io });
    expect(result.ok).toBe(false);
    const missing = result.findings.filter((f) => f.check === "config-exists" && f.severity === "fail");
    expect(missing.length).toBe(3); // claude-desktop, windsurf, kimi-code
    expect(missing[0].fix).toContain("npx @phantomid/mcp-server init --client");
  });

  it("fails closed on invalid JSON and points at the .bak restore", async () => {
    const fs = fakeFs({
      [CURSOR_CFG]: "{oops",
      [`${HOME}/Library/Application Support/Claude/claude_desktop_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.codeium/windsurf/mcp_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.kimi-code/mcp.json`]: JSON.stringify(STDIO_ENTRY),
    });
    const io = fs.io(HOME, "darwin", okFetch());
    const result = await runDoctor({ argv: ["--client", "cursor"], io });
    expect(result.ok).toBe(false);
    const bad = result.findings.find((f) => f.check === "config-json");
    expect(bad?.severity).toBe("fail");
    expect(bad?.fix).toContain(".bak");
  });

  it("warns when the entry is present but npx lacks -y (client would hang)", async () => {
    const noDashY = { mcpServers: { [SERVER_KEY]: { command: "npx", args: ["@phantomid/mcp-server@latest"] } } };
    const fs = fakeFs({
      [CURSOR_CFG]: JSON.stringify(noDashY),
      [`${HOME}/Library/Application Support/Claude/claude_desktop_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.codeium/windsurf/mcp_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.kimi-code/mcp.json`]: JSON.stringify(STDIO_ENTRY),
    });
    const io = fs.io(HOME, "darwin", okFetch());
    const result = await runDoctor({ argv: ["--client", "cursor"], io });
    expect(result.ok).toBe(true);
    expect(result.findings.some((f) => f.severity === "warn" && f.message.includes('"-y"'))).toBe(true);
  });

  it("fails when PHANTOM_API_URL is insecure http on a remote host", async () => {
    const insecure = {
      mcpServers: { [SERVER_KEY]: { command: "npx", args: ["-y", "@phantomid/mcp-server@latest"], env: { PHANTOM_API_URL: "http://api.evil.example" } } },
    };
    const fs = fakeFs({
      [CURSOR_CFG]: JSON.stringify(insecure),
      [`${HOME}/Library/Application Support/Claude/claude_desktop_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.codeium/windsurf/mcp_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.kimi-code/mcp.json`]: JSON.stringify(STDIO_ENTRY),
    });
    const io = fs.io(HOME, "darwin", okFetch());
    const result = await runDoctor({ argv: ["--client", "cursor"], io });
    expect(result.ok).toBe(false);
    const envFinding = result.findings.find((f) => f.check === "entry-env");
    expect(envFinding?.severity).toBe("fail");
    expect(envFinding?.message).toMatch(/insecure http/);
  });

  it("fails closed with no network: health and initialize report FAIL, not OK", async () => {
    const fs = fakeFs();
    await seedAllClients(fs.files);
    const noNet: DoctorIO["fetchImpl"] = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    const io = fs.io(HOME, "darwin", noNet);
    const result = await runDoctor({ argv: [], io });
    expect(result.ok).toBe(false);
    const health = result.findings.find((f) => f.check === "health");
    const init = result.findings.find((f) => f.check === "mcp-initialize");
    expect(health?.severity).toBe("fail");
    expect(init?.severity).toBe("fail");
    expect(health?.fix).toContain("--offline");
  });

  it("--offline skips connectivity and passes on healthy configs", async () => {
    const fs = fakeFs();
    await seedAllClients(fs.files);
    const io = fs.io(HOME, "darwin", async () => {
      throw new Error("must not be called in --offline mode");
    });
    const result = await runDoctor({ argv: ["--offline"], io });
    expect(result.ok).toBe(true);
    expect(result.findings.some((f) => f.check === "network" && f.severity === "warn")).toBe(true);
  });

  it("fails when MCP initialize returns an error body", async () => {
    const fs = fakeFs();
    await seedAllClients(fs.files);
    const badMcp: DoctorIO["fetchImpl"] = async (url) => {
      if (url.endsWith("/health")) return { ok: true, status: 200, text: async () => "{}" };
      return { ok: false, status: 401, statusText: "Unauthorized", text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "unauthorized" } }) };
    };
    const io = fs.io(HOME, "darwin", badMcp);
    const result = await runDoctor({ argv: [], io });
    expect(result.ok).toBe(false);
    expect(result.findings.find((f) => f.check === "mcp-initialize")?.severity).toBe("fail");
    expect(result.findings.find((f) => f.check === "health")?.severity).toBe("pass");
  });

  it("accepts url-based remote entries and flags non-https urls", async () => {
    const remoteEntry = { mcpServers: { [SERVER_KEY]: { url: "https://pay.idphantom.com/mcp", headers: { Authorization: "Bearer pk_live_x" } } } };
    const fs = fakeFs({
      [CURSOR_CFG]: JSON.stringify(remoteEntry),
      [`${HOME}/Library/Application Support/Claude/claude_desktop_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.codeium/windsurf/mcp_config.json`]: JSON.stringify(STDIO_ENTRY),
      [`${HOME}/.kimi-code/mcp.json`]: JSON.stringify(STDIO_ENTRY),
    });
    const io = fs.io(HOME, "darwin", okFetch());
    const good = await runDoctor({ argv: ["--client", "cursor", "--offline"], io });
    expect(good.ok).toBe(true);

    fs.files.set(CURSOR_CFG, JSON.stringify({ mcpServers: { [SERVER_KEY]: { url: "http://pay.idphantom.com/mcp" } } }));
    const bad = await runDoctor({ argv: ["--client", "cursor", "--offline"], io });
    expect(bad.ok).toBe(false);
  });
});
