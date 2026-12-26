import { describe, expect, it } from "vitest";
import { mergeServerEntry, runInitWizard, type InitIO } from "../src/cli/init";
import { buildServerEntry, CLIENTS, SERVER_KEY } from "../src/cli/clients";

/** Fs simulado: init y doctor deben correr herméticos (sin tocar el disco
 *  real del desarrollador y sin red). */
function fakeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const dirs = new Set<string>();
  const writes: string[] = [];
  const copies: { src: string; dest: string }[] = [];
  return {
    files,
    writes,
    copies,
    io: (home: string, platform: NodeJS.Platform, isTTY = false, env: NodeJS.ProcessEnv = {}): InitIO => ({
      home,
      platform,
      env,
      stdout: { write: (s: string) => { writes.push(s); return true; } },
      stderr: { write: (s: string) => { writes.push(s); return true; } },
      isTTY,
      readFile: (path) => (files.has(path) ? files.get(path) : undefined),
      writeFile: (path, content) => {
        files.set(path, content);
        writes.push(`W ${path}`);
      },
      mkdirp: (dir) => {
        dirs.add(dir);
      },
      copyFile: (src, dest) => {
        copies.push({ src, dest });
        files.set(dest, files.get(src) ?? "");
      },
      pathExists: (path) => files.has(path) || dirs.has(path),
      prompt: () => Promise.reject(new Error("unexpected prompt in non-interactive test")),
    }),
  };
}

describe("mergeServerEntry", () => {
  it("creates a fresh config with only the phantom-id server", () => {
    const { text } = mergeServerEntry(undefined, { command: "npx", args: ["-y", "@phantomid/mcp-server@latest"] });
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.mcpServers)).toEqual([SERVER_KEY]);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("preserves other servers and top-level keys", () => {
    const existing = JSON.stringify({ theme: "dark", mcpServers: { other: { command: "node", args: ["x.js"] } } });
    const { text, backupWorthy } = mergeServerEntry(existing, { command: "npx", args: ["-y", "@phantomid/mcp-server@latest"] });
    expect(backupWorthy).toBe(false);
    const parsed = JSON.parse(text);
    expect(parsed.theme).toBe("dark");
    expect(parsed.mcpServers.other).toEqual({ command: "node", args: ["x.js"] });
    expect(parsed.mcpServers[SERVER_KEY].command).toBe("npx");
  });

  it("flags invalid JSON as backup-worthy instead of crashing", () => {
    const { backupWorthy, warning, text } = mergeServerEntry("{ not json", { command: "npx" });
    expect(backupWorthy).toBe(true);
    expect(warning).toMatch(/invalid JSON/);
    expect(JSON.parse(text).mcpServers[SERVER_KEY]).toEqual({ command: "npx" });
  });
});

describe("runInitWizard", () => {
  it("writes a valid remote config for Cursor on macOS", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    const result = await runInitWizard({ argv: ["--client", "cursor", "--yes"], io });
    expect(result.written).toEqual([{ client: "cursor", path: "/Users/dev/.cursor/mcp.json" }]);
    const written = JSON.parse(fs.files.get("/Users/dev/.cursor/mcp.json") ?? "{}");
    const entry = written.mcpServers[SERVER_KEY];
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", "@phantomid/mcp-server@latest"]);
    // remote = production default: no PHANTOM_API_URL needed
    expect(entry.env).toBeUndefined();
  });

  it("wraps npx in cmd /c for Claude Desktop on Windows and uses APPDATA", async () => {
    const fs = fakeFs();
    const env = { APPDATA: "C:/Users/dev/AppData/Roaming" };
    const io = fs.io("C:/Users/dev", "win32", false, env);
    const result = await runInitWizard({ argv: ["--client", "claude-desktop", "--yes"], io });
    expect(result.written[0].path).toBe("C:/Users/dev/AppData/Roaming/Claude/claude_desktop_config.json");
    const entry = JSON.parse(fs.files.get(result.written[0].path) ?? "{}").mcpServers[SERVER_KEY];
    expect(entry.command).toBe("cmd");
    expect(entry.args).toEqual(["/c", "npx", "-y", "@phantomid/mcp-server@latest"]);
  });

  it("does NOT wrap npx for Cursor on Windows (only Claude Desktop needs it)", async () => {
    const fs = fakeFs();
    const io = fs.io("C:/Users/dev", "win32", false, { APPDATA: "C:/Users/dev/AppData/Roaming" });
    await runInitWizard({ argv: ["--client", "cursor", "--yes"], io });
    const entry = JSON.parse(fs.files.get("C:/Users/dev/.cursor/mcp.json") ?? "{}").mcpServers[SERVER_KEY];
    expect(entry.command).toBe("npx");
  });

  it("writes Windsurf and Kimi Code configs at their documented paths", async () => {
    const fs = fakeFs();
    const io = fs.io("/home/dev", "linux");
    await runInitWizard({ argv: ["--client", "windsurf", "--client", "kimi-code", "--yes"], io });
    expect(fs.files.has("/home/dev/.codeium/windsurf/mcp_config.json")).toBe(true);
    expect(fs.files.has("/home/dev/.kimi-code/mcp.json")).toBe(true);
    const kimi = JSON.parse(fs.files.get("/home/dev/.kimi-code/mcp.json") ?? "{}");
    expect(kimi.mcpServers[SERVER_KEY].args).toContain("@phantomid/mcp-server@latest");
  });

  it("local mode sets PHANTOM_API_URL and stores the API key in env", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    await runInitWizard({
      argv: ["--client", "cursor", "--mode", "local", "--api-url", "http://localhost:7100/", "--api-key", "pk_live_x", "--yes"],
      io,
    });
    const entry = JSON.parse(fs.files.get("/Users/dev/.cursor/mcp.json") ?? "{}").mcpServers[SERVER_KEY];
    expect(entry.env).toEqual({ PHANTOM_API_URL: "http://localhost:7100", PHANTOM_API_KEY: "pk_live_x" });
  });

  it("refuses insecure http local API URLs on remote hosts", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    await expect(
      runInitWizard({ argv: ["--client", "cursor", "--mode", "local", "--api-url", "http://api.internal:9000", "--yes"], io }),
    ).rejects.toThrow(/refusing insecure/);
    expect(fs.files.size).toBe(0);
  });

  it("merges into an existing client config without touching other servers", async () => {
    const existing = JSON.stringify({ mcpServers: { filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"] } } });
    const fs = fakeFs({ "/Users/dev/.cursor/mcp.json": existing });
    const io = fs.io("/Users/dev", "darwin");
    await runInitWizard({ argv: ["--client", "cursor", "--yes"], io });
    const parsed = JSON.parse(fs.files.get("/Users/dev/.cursor/mcp.json") ?? "{}");
    expect(parsed.mcpServers.filesystem).toBeDefined();
    expect(parsed.mcpServers[SERVER_KEY]).toBeDefined();
    expect(fs.copies).toEqual([]);
  });

  it("backs up an invalid config before replacing it", async () => {
    const fs = fakeFs({ "/Users/dev/.cursor/mcp.json": "{broken" });
    const io = fs.io("/Users/dev", "darwin");
    const result = await runInitWizard({ argv: ["--client", "cursor", "--yes"], io });
    expect(result.written[0].backup).toBe("/Users/dev/.cursor/mcp.json.bak");
    expect(fs.copies).toEqual([{ src: "/Users/dev/.cursor/mcp.json", dest: "/Users/dev/.cursor/mcp.json.bak" }]);
    expect(fs.writes.some((w) => w.includes("warning"))).toBe(true);
    expect(JSON.parse(fs.files.get("/Users/dev/.cursor/mcp.json") ?? "{}").mcpServers[SERVER_KEY]).toBeDefined();
  });

  it("fails useful in a non-TTY without --yes: prints the snippet, writes nothing", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    const result = await runInitWizard({ argv: ["--client", "cursor"], io });
    expect(result.written).toEqual([]);
    expect(result.printed).toBe(true);
    expect(fs.files.size).toBe(0);
    const output = fs.writes.join("");
    expect(output).toContain('"mcpServers"');
    expect(output).toContain("Apply with: npx @phantomid/mcp-server init");
  });

  it("--print emits the snippet without writing files", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    const result = await runInitWizard({ argv: ["--client", "all", "--print"], io });
    expect(result.printed).toBe(true);
    expect(fs.files.size).toBe(0);
    const output = JSON.parse(fs.writes.join("").trim());
    for (const client of CLIENTS) {
      expect(output[client.id].config.mcpServers[SERVER_KEY]).toBeDefined();
    }
  });

  it("buildServerEntry flags: remote mode carries no PHANTOM_API_URL", () => {
    const cursor = CLIENTS.find((c) => c.id === "cursor")!;
    expect(buildServerEntry({ mode: "remote", platform: "linux", client: cursor })).toEqual({
      command: "npx",
      args: ["-y", "@phantomid/mcp-server@latest"],
    });
  });

  it("rejects unknown client and unknown mode with clear errors", async () => {
    const fs = fakeFs();
    const io = fs.io("/Users/dev", "darwin");
    await expect(runInitWizard({ argv: ["--client", "vscode", "--yes"], io })).rejects.toThrow(/unknown client/);
    await expect(runInitWizard({ argv: ["--client", "cursor", "--mode", "hybrid", "--yes"], io })).rejects.toThrow(/--mode must be/);
  });
});
