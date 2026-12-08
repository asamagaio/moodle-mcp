import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { signIn as defaultSignIn, type SignIn } from "./auth.js";
import { tokenLocation } from "./config.js";
import type { SiteInfo } from "./moodle.js";

const PAGE_LIFETIME_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_BODY_BYTES = 8 * 1024;

export interface LoginFlow {
  /** One-time address of the sign-in page on this computer. */
  url: string;
  /** Resolves when the user has signed in; rejects on timeout, too many attempts or cancel. */
  done: Promise<SiteInfo>;
  close: () => void;
}

let active: LoginFlow | undefined;

/**
 * Serves a sign-in form on 127.0.0.1 so that the password is typed into a
 * browser page and never passes through the model or the chat. The page lives
 * at an unguessable path, accepts requests only for its own host and origin,
 * and shuts down after one successful sign-in or five minutes.
 */
export async function startLoginFlow(base: string, signIn: SignIn = defaultSignIn): Promise<LoginFlow> {
  if (active) return active;

  const nonce = randomBytes(24).toString("hex");
  const path = `/login/${nonce}`;
  const host = new URL(base).host;
  let attempts = 0;
  let busy = false;
  let settle!: { resolve: (s: SiteInfo) => void; reject: (e: Error) => void };
  const done = new Promise<SiteInfo>((resolve, reject) => (settle = { resolve, reject }));
  done.catch(() => {}); // the tool handler awaits it; an unobserved timeout must not crash the server

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, page(host, path, "Something went wrong. Try again."));
    });
  });

  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    if (active === flow) active = undefined;
  };
  const timer = setTimeout(() => {
    settle.reject(new Error("The sign-in page expired after five minutes."));
    close();
  }, PAGE_LIFETIME_MS);
  timer.unref();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // A request for any other host name is a DNS rebinding attempt.
    if (req.headers.host !== new URL(origin).host) return send(res, 403, "Forbidden");
    if (new URL(req.url ?? "/", origin).pathname !== path) return send(res, 404, "Not found");

    if (req.method === "GET") return send(res, 200, page(host, path));
    if (req.method !== "POST") return send(res, 405, "Method not allowed");
    if (req.headers.origin !== origin) return send(res, 403, "Forbidden");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return send(res, 403, "Forbidden");
    if (busy) return send(res, 429, page(host, path, "A sign-in is already in progress."));

    const form = new URLSearchParams(await readBody(req));
    const username = (form.get("username") ?? "").trim();
    const password = form.get("password") ?? "";
    if (!username || !password) return send(res, 400, page(host, path, "Enter both your username and your password."));

    attempts += 1;
    busy = true;
    try {
      const site = await signIn(base, username, password);
      send(res, 200, successPage(site));
      settle.resolve(site);
      res.once("finish", close);
    } catch (err) {
      const left = MAX_ATTEMPTS - attempts;
      if (left <= 0) {
        send(res, 403, closedPage("Too many failed attempts. Ask the agent to open a new sign-in page."));
        settle.reject(new Error("Sign-in failed too many times."));
        res.once("finish", close);
      } else {
        const reason = (err as Error).message.replace(/[.\s]+$/, "");
        send(res, 401, page(host, path, `${reason}. ${left} ${left === 1 ? "attempt" : "attempts"} left.`, username));
      }
    } finally {
      busy = false;
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const flow: LoginFlow = { url: `http://127.0.0.1:${port}${path}`, done, close };
  active = flow;
  return flow;
}

/** Opens the page in the default browser. Returns false when that is not possible. */
export function openInBrowser(url: string): Promise<boolean> {
  if (process.env.MOODLE_MCP_NO_BROWSER) return Promise.resolve(false);
  const [cmd, args] =
    process.platform === "darwin"
      ? ["/usr/bin/open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve) => execFile(cmd, args, (err) => resolve(!err)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": body.startsWith("<!doctype") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    // Not "no-referrer": browsers then post the form with "Origin: null" and the origin check would refuse it.
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const STYLE = `
  :root { color-scheme: light dark; --ink: #111; --bg: #fbfbfa; --line: #d9d9d4; --muted: #6b6b66; --accent: #e2b020; --err: #b3261e; }
  @media (prefers-color-scheme: dark) { :root { --ink: #f4f4f1; --bg: #111; --line: #3a3a37; --muted: #a3a39d; --err: #ff8a80; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink);
    font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 24px; }
  main { width: 100%; max-width: 400px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  p { margin: 0 0 20px; color: var(--muted); }
  label { display: block; font-weight: 600; font-size: 14px; margin: 16px 0 6px; }
  input { width: 100%; padding: 11px 12px; font: inherit; color: inherit; background: transparent; border: 1px solid var(--line); border-radius: 8px; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: transparent; }
  button { margin-top: 24px; width: 100%; padding: 12px; font: inherit; font-weight: 700; color: #111; background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
  .err { color: var(--err); border-left: 3px solid var(--err); padding-left: 12px; margin: 16px 0 0; }
  .note { font-size: 13px; margin: 20px 0 0; }
  code { font-size: 0.95em; }
`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

function page(host: string, path: string, error?: string, username = ""): string {
  return shell(
    "Sign in to Moodle",
    `<h1>Sign in to Moodle</h1>
<p>Connects the Moodle MCP server on this computer to <strong>${esc(host)}</strong>.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="${esc(path)}" autocomplete="on">
  <label for="username">Username</label>
  <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${esc(username)}" ${username ? "" : "autofocus"}>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required ${username ? "autofocus" : ""}>
  <button type="submit">Sign in</button>
</form>
<p class="note">Your password is sent once to ${esc(host)} to get an access token. Only the token is saved, in ${esc(tokenLocation())}. This page closes after five minutes.</p>`,
  );
}

function successPage(site: SiteInfo): string {
  return shell(
    "Signed in",
    `<h1>Signed in</h1>
<p>Connected to <strong>${esc(site.sitename)}</strong> as <strong>${esc(site.fullname)}</strong>.</p>
<p>You can close this tab and go back to the conversation.</p>`,
  );
}

function closedPage(message: string): string {
  return shell("Sign-in closed", `<h1>Sign-in closed</h1><p>${esc(message)}</p>`);
}
