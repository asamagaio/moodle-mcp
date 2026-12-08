import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const DEFAULT_BASE_URL = "https://elearning.thelisbonmba.com";
export const KEYCHAIN_SERVICE = "moodle-mcp";
/** The web service every Moodle site exposes for the official mobile app. */
export const WS_SERVICE = "moodle_mobile_app";

export function baseUrl(): string {
  const raw = (process.env.MOODLE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("MOODLE_URL must be an https:// address");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      "Not signed in to Moodle. Call the moodle_login tool: it opens a sign-in page in the user's browser and stores the token on this computer.",
    );
    this.name = "MissingTokenError";
  }
}

function keychainAccount(base: string): string {
  return new URL(base).host;
}

/**
 * Each person signs in with their own account and the token stays on their own
 * computer: in the Keychain on macOS, elsewhere in a file only they can read.
 */
export function tokenFilePath(base: string): string {
  const root =
    process.env.MOODLE_MCP_HOME ??
    (process.platform === "win32"
      ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "moodle-mcp")
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "moodle-mcp"));
  return join(root, `${keychainAccount(base).replace(/[^A-Za-z0-9.-]/g, "_")}.token`);
}

function useKeychain(): boolean {
  return process.platform === "darwin" && !process.env.MOODLE_MCP_HOME;
}

export function tokenLocation(): string {
  return useKeychain() ? "the macOS Keychain" : "a private file on this computer";
}

/** Token from MOODLE_TOKEN, else from this computer's store. Never logged. */
export async function readToken(base: string): Promise<string> {
  const env = process.env.MOODLE_TOKEN?.trim();
  if (env) return env;
  if (useKeychain()) {
    try {
      const { stdout } = await execFileP("/usr/bin/security", [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        keychainAccount(base),
        "-w",
      ]);
      const token = stdout.trim();
      if (token) return token;
    } catch {
      // not stored yet
    }
  } else {
    const token = (await readFile(tokenFilePath(base), "utf8").catch(() => "")).trim();
    if (token) return token;
  }
  throw new MissingTokenError();
}

/**
 * Stores the token. On macOS the value goes to `security -i` on stdin so that
 * it never appears in the process list or the shell history.
 */
export async function storeToken(base: string, token: string): Promise<void> {
  if (!/^[A-Za-z0-9]+$/.test(token)) throw new Error("Unexpected token format");
  if (useKeychain()) {
    await runSecurity(
      `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${keychainAccount(base)} -l "Moodle MCP token" -w ${token}\n`,
    );
    return;
  }
  const file = tokenFilePath(base);
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
}

export async function deleteToken(base: string): Promise<boolean> {
  if (!useKeychain()) {
    try {
      await rm(tokenFilePath(base));
      return true;
    } catch {
      return false;
    }
  }
  try {
    await execFileP("/usr/bin/security", [
      "delete-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      keychainAccount(base),
    ]);
    return true;
  } catch {
    return false;
  }
}

function runSecurity(command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && !/error|failed/i.test(err)) resolve();
      else reject(new Error(`Keychain write failed${err ? `: ${err.trim()}` : ""}`));
    });
    child.stdin.end(command);
  });
}
