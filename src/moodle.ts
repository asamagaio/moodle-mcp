import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type Params = Record<string, unknown>;

export class MoodleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MoodleError";
  }
}

/**
 * Moodle's REST server takes PHP-style form fields:
 * { courseids: [3, 4], options: [{ name: "a", value: 1 }] } becomes
 * courseids[0]=3, courseids[1]=4, options[0][name]=a, options[0][value]=1.
 */
export function flatten(params: Params, prefix = "", out: [string, string][] = []): [string, string][] {
  for (const [key, value] of Object.entries(params)) {
    const name = prefix ? `${prefix}[${key}]` : key;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item !== null && typeof item === "object") flatten(item as Params, `${name}[${i}]`, out);
        else out.push([`${name}[${i}]`, scalar(item)]);
      });
    } else if (typeof value === "object") {
      flatten(value as Params, name, out);
    } else {
      out.push([name, scalar(value)]);
    }
  }
  return out;
}

function scalar(v: unknown): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  return String(v);
}

export interface SiteInfo {
  sitename: string;
  siteurl: string;
  userid: number;
  username: string;
  fullname: string;
  release?: string;
  functions: { name: string; version: string }[];
}

export interface DownloadResult {
  path: string;
  bytes: number;
  skipped: boolean;
}

const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

export class MoodleClient {
  private siteInfo?: Promise<SiteInfo>;

  constructor(
    private readonly base: string,
    private readonly getToken: () => Promise<string>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get baseUrl(): string {
    return this.base;
  }

  /** Calls one web service function. The token travels in the POST body, not the URL. */
  async call<T = unknown>(wsfunction: string, params: Params = {}): Promise<T> {
    const body = new URLSearchParams();
    body.set("wstoken", await this.getToken());
    body.set("wsfunction", wsfunction);
    body.set("moodlewsrestformat", "json");
    for (const [k, v] of flatten(params)) body.append(k, v);

    const res = await this.fetchImpl(`${this.base}/webservice/rest/server.php`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new MoodleError("http", `Moodle answered HTTP ${res.status}`);
    const text = await res.text();
    let data: unknown;
    try {
      data = text === "" ? null : JSON.parse(text);
    } catch {
      throw new MoodleError("badresponse", "Moodle did not answer with JSON");
    }
    if (data !== null && typeof data === "object" && !Array.isArray(data) && "exception" in data) {
      const e = data as { errorcode?: string; message?: string };
      const code = e.errorcode ?? "error";
      const hint =
        code === "invalidtoken" ? " The stored token no longer works: call the moodle_login tool to sign in again." : "";
      throw new MoodleError(code, `${e.message ?? "Moodle error"} (${code}).${hint}`);
    }
    return data as T;
  }

  /** Cached for the life of the process: who the token belongs to and what it may call. */
  site(): Promise<SiteInfo> {
    this.siteInfo ??= this.call<SiteInfo>("core_webservice_get_site_info").catch((err) => {
      this.siteInfo = undefined;
      throw err;
    });
    return this.siteInfo;
  }

  /** After a new sign-in the cached account may be someone else's. */
  forgetSite(): void {
    this.siteInfo = undefined;
  }

  async userId(): Promise<number> {
    return (await this.site()).userid;
  }

  /** Only files served by this Moodle site may be fetched with the token. */
  assertFileUrl(fileUrl: string): URL {
    const url = new URL(fileUrl);
    const base = new URL(this.base);
    if (url.protocol !== "https:" || url.host !== base.host) {
      throw new MoodleError("badurl", `Only files on ${base.host} can be downloaded`);
    }
    if (!/\/pluginfile\.php\//.test(url.pathname)) {
      throw new MoodleError("badurl", "Not a Moodle file URL (expected a pluginfile.php address)");
    }
    url.searchParams.delete("token");
    // Token-authenticated downloads go through /webservice/pluginfile.php.
    if (!url.pathname.includes("/webservice/pluginfile.php/")) {
      url.pathname = url.pathname.replace("/pluginfile.php/", "/webservice/pluginfile.php/");
    }
    return url;
  }

  async download(fileUrl: string, destDir?: string, overwrite = false): Promise<DownloadResult> {
    const url = this.assertFileUrl(fileUrl);
    const dir = resolve(expandHome(destDir ?? "~/Downloads/moodle"));
    const name = safeName(decodeURIComponent(basename(url.pathname)));
    const path = join(dir, name);

    if (!overwrite) {
      const existing = await stat(path).catch(() => null);
      if (existing?.isFile()) return { path, bytes: existing.size, skipped: true };
    }

    const body = new URLSearchParams({ token: await this.getToken() });
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok || !res.body) throw new MoodleError("http", `Download failed with HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const e = (await res.json()) as { errorcode?: string; error?: string; message?: string };
      throw new MoodleError(e.errorcode ?? "download", e.error ?? e.message ?? "Moodle refused the download");
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) throw new MoodleError("toolarge", "File is larger than 500 MB");

    await mkdir(dir, { recursive: true });
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(path));
    const written = await stat(path);
    return { path, bytes: written.size, skipped: false };
  }
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

export function safeName(name: string): string {
  const cleaned = name
    .replace(/[\/\\\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned || "file";
}

/** Unix seconds to ISO, or null for Moodle's "not set" zero. */
export function iso(ts: unknown): string | null {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#039;": "'",
  "&nbsp;": " ",
  "&ndash;": "–",
  "&mdash;": "—",
};

/** Moodle descriptions and posts are HTML; models read plain text better. */
export function text(html: unknown, max = 4000): string {
  if (typeof html !== "string" || html === "") return "";
  const plain = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const l = label.replace(/<[^>]+>/g, "").trim();
      return l && l !== href ? `${l} (${href})` : href;
    })
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|nbsp|ndash|mdash|#0?39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}… [truncated]` : plain;
}
