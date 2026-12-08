import { afterEach, describe, expect, it } from "vitest";
import { startLoginFlow, type LoginFlow } from "../src/loginPage.js";
import type { SiteInfo } from "../src/moodle.js";

const BASE = "https://moodle.example.test";
const SITE: SiteInfo = {
  sitename: "Test <School>",
  siteurl: BASE,
  userid: 7,
  username: "ana",
  fullname: "Ana Test",
  functions: [],
};

let flow: LoginFlow | undefined;
afterEach(() => flow?.close());

function post(url: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(url).origin, ...headers },
    body: new URLSearchParams(fields),
  });
}

describe("local sign-in page", () => {
  it("serves the form only at its one-time address, with no caching", async () => {
    flow = await startLoginFlow(BASE, async () => SITE);
    const url = new URL(flow.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toMatch(/^\/login\/[0-9a-f]{48}$/);

    const res = await fetch(flow.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    // "no-referrer" would make browsers post the form with "Origin: null".
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    const html = await res.text();
    expect(html).toContain('type="password"');
    expect(html).toContain("moodle.example.test");

    expect((await fetch(`${url.origin}/`)).status).toBe(404);
    expect((await fetch(`${url.origin}/login/${"0".repeat(48)}`)).status).toBe(404);
  });

  it("refuses posts from another origin", async () => {
    let called = false;
    flow = await startLoginFlow(BASE, async () => {
      called = true;
      return SITE;
    });
    const res = await post(flow.url, { username: "ana", password: "pw" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect((await post(flow.url, { username: "ana", password: "pw" }, { Origin: "null" })).status).toBe(403);
    expect((await post(flow.url, { username: "ana", password: "pw" }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect(called).toBe(false);
  });

  it("signs in, shows who it is, resolves and shuts down", async () => {
    const seen: string[][] = [];
    flow = await startLoginFlow(BASE, async (base, username, password) => {
      seen.push([base, username, password]);
      return SITE;
    });
    const url = flow.url;
    const res = await post(url, { username: " ana ", password: "p&w d" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Ana Test");
    expect(html).toContain("Test &lt;School&gt;");
    expect(html).not.toContain("p&w d");
    expect(seen).toEqual([[BASE, "ana", "p&w d"]]);
    await expect(flow.done).resolves.toEqual(SITE);
    await new Promise((r) => setTimeout(r, 50));
    await expect(fetch(url)).rejects.toThrow();
  });

  it("shows the error, keeps the username and closes after five failures", async () => {
    flow = await startLoginFlow(BASE, async () => {
      throw new Error("Invalid login, please try again");
    });
    const first = await post(flow.url, { username: "ana", password: "wrong" });
    expect(first.status).toBe(401);
    const html = await first.text();
    expect(html).toContain("Invalid login, please try again. 4 attempts left.");
    expect(html).toContain('value="ana"');
    expect(html).not.toContain("wrong");

    for (let i = 0; i < 3; i++) expect((await post(flow.url, { username: "ana", password: "wrong" })).status).toBe(401);
    const last = await post(flow.url, { username: "ana", password: "wrong" });
    expect(last.status).toBe(403);
    await expect(flow.done).rejects.toThrow(/too many times/);
  });

  it("asks for both fields without counting an attempt", async () => {
    flow = await startLoginFlow(BASE, async () => SITE);
    const res = await post(flow.url, { username: "ana", password: "" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter both");
  });
});
