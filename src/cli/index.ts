/**
 * AGP-134 — wiring real del CLI (fs, readline, fetch) sobre la lógica pura de
 * init.ts / doctor.ts. src/index.ts despacha aquí los subcomandos `init`
 * (wizard) y `doctor`.
 */
import * as fs from "node:fs";
import * as readline from "node:readline";
import { runInitWizard, type InitIO } from "./init";
import { runDoctor, type DoctorIO } from "./doctor";
import type { OsPlatform } from "./clients";

export { runInitWizard, runDoctor };
export { CLIENTS, buildServerEntry, SERVER_KEY } from "./clients";
export type { ClientId, ClientSpec, EntryMode } from "./clients";

function realInitIO(): InitIO {
  return {
    home: osHome(),
    platform: process.platform,
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    readFile: (path) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : undefined),
    writeFile: (path, content) => fs.writeFileSync(path, content, "utf8"),
    mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
    copyFile: (src, dest) => fs.copyFileSync(src, dest),
    pathExists: (path) => fs.existsSync(path),
    prompt: ask,
  };
}

function realDoctorIO(): DoctorIO {
  return {
    home: osHome(),
    platform: process.platform,
    env: process.env,
    stdout: process.stdout,
    isTTY: Boolean(process.stdout.isTTY),
    readFile: (path) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : undefined),
    pathExists: (path) => fs.existsSync(path),
    fetchImpl: (url, init) => fetch(url, init),
  };
}

function osHome(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME;
  if (!home) throw new Error("cannot determine home directory (USERPROFILE/HOME unset)");
  return home.replace(/\\/g, "/");
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Exit code: 0 ok, 1 fallo (doctor fail-closed) o excepción. */
export async function dispatchCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "init") {
      await runInitWizard({ argv: rest, io: realInitIO() });
      return 0;
    }
    if (cmd === "doctor") {
      const result = await runDoctor({ argv: rest, io: realDoctorIO() });
      return result.ok ? 0 : 1;
    }
    process.stderr.write(`unknown command: ${cmd ?? ""}\n`);
    return 1;
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

export type { OsPlatform };
