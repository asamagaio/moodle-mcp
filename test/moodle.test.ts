import { describe, expect, it } from "vitest";
import { MoodleClient, MoodleError, flatten, iso, safeName, text } from "../src/moodle.js";
import { gradeRow, isReadFunction } from "../src/server.js";

const BASE = "https://moodle.example.test";

function client(respond: (url: string, body: URLSearchParams) => Response) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body as URLSearchParams;
    calls.push({ url, body });
    return respond(url, body);
  }) as typeof fetch;
  return { moodle: new MoodleClient(BASE, async () => "secrettoken", fetchImpl), calls };
}

describe("flatten", () => {
  it("encodes arrays and nested objects the way Moodle expects", () => {
    expect(
      flatten({ courseids: [3, 4], options: [{ name: "a", value: true }], userid: 7, skip: undefined }),
    ).toEqual([
      ["courseids[0]", "3"],
      ["courseids[1]", "4"],
      ["options[0][name]", "a"],
      ["options[0][value]", "1"],
      ["userid", "7"],
    ]);
  });
});

describe("MoodleClient.call", () => {
  it("sends the token in the body and never in the URL", async () => {
    const { moodle, calls } = client(() => Response.json([{ id: 1 }]));
    await expect(moodle.call("core_enrol_get_users_courses", { userid: 7 })).resolves.toEqual([{ id: 1 }]);
    expect(calls[0].url).toBe(`${BASE}/webservice/rest/server.php`);
    expect(calls[0].url).not.toContain("secrettoken");
    expect(calls[0].body.get("wstoken")).toBe("secrettoken");
    expect(calls[0].body.get("wsfunction")).toBe("core_enrol_get_users_courses");
    expect(calls[0].body.get("userid")).toBe("7");
  });

  it("turns a Moodle exception into an error with a login hint", async () => {
    const { moodle } = client(() =>
      Response.json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" }),
    );
    await expect(moodle.call("core_webservice_get_site_info")).rejects.toThrow(/Invalid token.*moodle_login/);
    await expect(moodle.call("core_webservice_get_site_info")).rejects.toBeInstanceOf(MoodleError);
  });
});

describe("file URLs", () => {
  const { moodle } = client(() => new Response(""));

  it("rewrites to the token endpoint and drops any token in the URL", () => {
    const url = moodle.assertFileUrl(`${BASE}/pluginfile.php/12/mod_resource/content/1/Slides.pdf?token=abc&forcedownload=1`);
    expect(url.pathname).toBe("/webservice/pluginfile.php/12/mod_resource/content/1/Slides.pdf");
    expect(url.searchParams.has("token")).toBe(false);
  });

  it("refuses other hosts and non-file addresses", () => {
    expect(() => moodle.assertFileUrl("https://evil.example/pluginfile.php/1/a.pdf")).toThrow(/Only files on/);
    expect(() => moodle.assertFileUrl(`${BASE}/login/index.php`)).toThrow(/Not a Moodle file URL/);
    expect(() => moodle.assertFileUrl(`http://moodle.example.test/pluginfile.php/1/a.pdf`)).toThrow();
  });
});

describe("helpers", () => {
  it("formats timestamps and treats zero as unset", () => {
    expect(iso(0)).toBeNull();
    expect(iso(1765238400)).toBe("2025-12-09T00:00:00.000Z");
  });

  it("converts HTML to readable text", () => {
    expect(text('<p>Read <a href="https://x.test/a">the case</a> &amp; prepare.</p><ul><li>One</li><li>Two</li></ul>')).toBe(
      "Read the case (https://x.test/a) & prepare.\n- One\n- Two",
    );
  });

  it("keeps file names inside the destination folder", () => {
    expect(safeName("../../etc/passwd")).toBe("_.._etc_passwd");
    expect(safeName("Session 3 – Slides.pdf")).toBe("Session 3 – Slides.pdf");
  });
});

describe("moodle_call guard", () => {
  it("accepts read functions only", () => {
    for (const ok of ["core_course_get_contents", "mod_resource_get_resources_by_courses", "core_course_search_courses"]) {
      expect(isReadFunction(ok)).toBe(true);
    }
    for (const no of [
      "mod_assign_save_submission",
      "mod_forum_add_discussion",
      "core_user_update_users",
      "core_message_send_instant_messages",
      "mod_assign_submit_for_grading",
      "core_course_delete_courses",
      "tool_mobile_get_autologin_key",
      "tool_mobile_get_tokens_for_qr_login",
    ]) {
      expect(isReadFunction(no)).toBe(false);
    }
  });
});

describe("gradeRow", () => {
  it("reads names, kinds and values out of the grade table cells", () => {
    const total = gradeRow({
      itemname: {
        content:
          '<div class="categoryitem"><img alt="Mean of grades" /><span class="d-block small dimmed_text" title="Aggregation">Aggregation</span><div class="rowtitle"><span class="gradeitemheader " title="Final Exam total" tabindex="0">Final Exam total</span></div></div>',
      },
      grade: { content: "16.50" },
      range: { content: "0&ndash;20" },
      percentage: { content: "82.50 %" },
      weight: { content: "25.00 %" },
    });
    expect(total).toMatchObject({ item: "Final Exam total", type: "Aggregation", grade: "16.50", range: "0–20", weight: "25.00 %" });

    const item = gradeRow({
      itemname: {
        content:
          '<span class="dimmed_text" title="Assignment">Assignment</span><a title="x" class="gradeitemheader " href="https://m.test/mod/assign/view.php?id=5&amp;a=1">Final Exam submission</a>',
      },
      grade: { content: "-" },
    });
    expect(item).toMatchObject({ item: "Final Exam submission", type: "Assignment", url: "https://m.test/mod/assign/view.php?id=5&a=1" });
  });
});

describe("token store outside the Keychain", () => {
  it("keeps one private file per site and removes it on logout", async () => {
    const { mkdtemp, stat } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const cfg = await import("../src/config.js");
    const saved = { home: process.env.MOODLE_MCP_HOME, token: process.env.MOODLE_TOKEN };
    process.env.MOODLE_MCP_HOME = await mkdtemp(join(tmpdir(), "moodle-mcp-test-"));
    delete process.env.MOODLE_TOKEN;
    try {
      await expect(cfg.readToken(BASE)).rejects.toBeInstanceOf(cfg.MissingTokenError);
      await cfg.storeToken(BASE, "abc123");
      expect(await cfg.readToken(BASE)).toBe("abc123");
      const file = cfg.tokenFilePath(BASE);
      expect(file.endsWith("moodle.example.test.token")).toBe(true);
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
      await expect(cfg.storeToken(BASE, "not a token; rm -rf")).rejects.toThrow(/format/);
      expect(await cfg.deleteToken(BASE)).toBe(true);
      await expect(cfg.readToken(BASE)).rejects.toBeInstanceOf(cfg.MissingTokenError);
    } finally {
      if (saved.home === undefined) delete process.env.MOODLE_MCP_HOME;
      else process.env.MOODLE_MCP_HOME = saved.home;
      if (saved.token !== undefined) process.env.MOODLE_TOKEN = saved.token;
    }
  });
});
