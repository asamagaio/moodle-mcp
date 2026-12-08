#!/usr/bin/env node
/**
 * Run by the user in their own terminal: asks for the Moodle username and
 * password, exchanges them for a web service token and stores only the token
 * in the macOS Keychain. The password is never written anywhere.
 * With --web the same sign-in happens on a local browser page instead.
 */
import { createInterface } from "node:readline/promises";
import { signIn } from "./auth.js";
import { baseUrl, deleteToken, tokenLocation } from "./config.js";
import { openInBrowser, startLoginFlow } from "./loginPage.js";

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error("Run this in a terminal so the password can be typed without echo."));
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("Cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const base = baseUrl();

  if (process.argv.includes("--logout")) {
    const removed = await deleteToken(base);
    process.stderr.write(removed ? "Token removed from this computer.\n" : "No stored token found.\n");
    return;
  }

  if (process.argv.includes("--web")) {
    const flow = await startLoginFlow(base);
    const opened = await openInBrowser(flow.url);
    process.stderr.write(opened ? "Sign-in page opened in your browser.\n" : `Open this page to sign in: ${flow.url}\n`);
    const site = await flow.done;
    process.stderr.write(`Signed in as ${site.fullname} on ${site.sitename}. Token stored in ${tokenLocation()}.\n`);
    return;
  }

  process.stderr.write(`Signing in to ${base}\n`);
  const username = await ask("Username: ");
  const password = await askHidden("Password (not shown): ");
  if (!username || !password) throw new Error("Username and password are both required.");

  const site = await signIn(base, username, password);
  process.stderr.write(
    `Signed in as ${site.fullname} on ${site.sitename}. Token stored in ${tokenLocation()} (${site.functions.length} functions available).\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`Login failed: ${(err as Error).message}\n`);
  process.exit(1);
});
