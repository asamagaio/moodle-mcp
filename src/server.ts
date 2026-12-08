import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { openInBrowser, startLoginFlow } from "./loginPage.js";
import { MoodleClient, iso, text, type Params } from "./moodle.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

/**
 * moodle_call is an escape hatch for functions without a dedicated tool. The
 * token can do everything the account can, so only read-shaped functions pass.
 */
export const READ_FUNCTION = /^[a-z][a-z0-9]*(_[a-z0-9]+)*_(get|search|list)(_[a-z0-9]+)*$/;
/** Read-shaped functions that hand out credentials (auto-login keys, QR login tokens) stay blocked. */
export const SENSITIVE_FUNCTION = /(token|autologin|password|secret|key|qr)/;

export function isReadFunction(name: string): boolean {
  return READ_FUNCTION.test(name) && !SENSITIVE_FUNCTION.test(name);
}

type Json = Record<string, any>;

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

async function guard(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

function stripToken(url: unknown): string | undefined {
  if (typeof url !== "string" || url === "") return undefined;
  try {
    const u = new URL(url);
    u.searchParams.delete("token");
    return u.toString();
  } catch {
    return url;
  }
}

function moduleView(m: Json) {
  const files = (m.contents ?? [])
    .filter((c: Json) => c.type === "file" || c.type === "url")
    .map((c: Json) => ({
      type: c.type,
      name: c.filename,
      url: stripToken(c.fileurl),
      bytes: c.filesize || undefined,
      mimetype: c.mimetype,
      modified: iso(c.timemodified),
    }));
  return {
    id: m.id,
    instance: m.instance,
    type: m.modname,
    name: m.name,
    url: m.url,
    visible: m.uservisible === false ? false : undefined,
    description: text(m.description, 1500) || undefined,
    dates: (m.dates ?? []).map((d: Json) => ({ label: d.label, at: iso(d.timestamp) })),
    files: files.length ? files : undefined,
  };
}

/** One row of Moodle's user grade report table, which is delivered as HTML cells. */
export function gradeRow(r: Json) {
  const html: string = r.itemname?.content ?? "";
  const header = /class="gradeitemheader[^"]*"[^>]*>([\s\S]*?)<\/(?:a|span)>/.exec(html);
  const kind = /dimmed_text"[^>]*>([\s\S]*?)<\/span>/.exec(html);
  const link = /<a[^>]*href="([^"]+)"/.exec(html);
  const cell = (c: Json | undefined) => text(c?.content, 2000) || undefined;
  return {
    item: text(header?.[1] ?? html, 200),
    type: kind ? text(kind[1], 60) : undefined,
    grade: cell(r.grade),
    range: cell(r.range),
    percentage: cell(r.percentage),
    weight: cell(r.weight),
    feedback: cell(r.feedback),
    url: link?.[1].replace(/&amp;/g, "&"),
  };
}

export function createServer(moodle: MoodleClient): McpServer {
  const server = new McpServer(
    { name: "moodle-mcp", version: "0.1.0" },
    {
      instructions:
        "Read-only access to the user's Moodle site: their courses, course materials, deadlines, forums and grades. Start with moodle_list_courses to get course ids. File URLs from moodle_course_contents can be saved locally with moodle_download_file. If a tool says the user is not signed in, call moodle_login; never ask for the Moodle password in the conversation.",
    },
  );

  server.registerTool(
    "moodle_login",
    {
      title: "Sign in to Moodle",
      description:
        "Opens a sign-in page in the user's browser, served by this MCP server on 127.0.0.1. The user types their Moodle username and password there; only the resulting token is stored, on their own computer. Use this when another tool reports that the user is not signed in or the token no longer works. Never ask for the password in the conversation. Waits up to wait_seconds for the user to finish.",
      inputSchema: {
        wait_seconds: z.number().int().min(0).max(240).optional().describe("How long to wait for the user to sign in. Default 120"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ wait_seconds }) => {
      try {
        const flow = await startLoginFlow(moodle.baseUrl);
        const opened = await openInBrowser(flow.url);
        const where = opened
          ? "The sign-in page is open in the user's browser."
          : `The browser could not be opened automatically. Ask the user to open ${flow.url}`;
        const waitMs = (wait_seconds ?? 120) * 1000;
        const site = await Promise.race([
          flow.done,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs).unref()),
        ]);
        if (!site) {
          return ok({
            signed_in: false,
            message: `${where} The user has not finished yet. The page stays open for five minutes; call moodle_whoami once they say they are done.`,
          });
        }
        moodle.forgetSite();
        return ok({ signed_in: true, site: site.sitename, user: site.fullname });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "moodle_whoami",
    {
      title: "Moodle account and site",
      description:
        "Shows which Moodle site and user the token belongs to. Set list_functions to see every web service function the site allows, which is useful before moodle_call.",
      inputSchema: { list_functions: z.boolean().optional().describe("Include the names of all available functions") },
      annotations: READ_ONLY,
    },
    ({ list_functions }) =>
      guard(async () => {
        const s = await moodle.site();
        return {
          site: s.sitename,
          url: s.siteurl,
          release: s.release,
          user: { id: s.userid, username: s.username, name: s.fullname },
          function_count: s.functions.length,
          functions: list_functions ? s.functions.map((f) => f.name).sort() : undefined,
        };
      }),
  );

  server.registerTool(
    "moodle_list_courses",
    {
      title: "List my courses",
      description: "Lists the courses the user is enrolled in, with ids, dates and progress.",
      inputSchema: {
        include_hidden: z.boolean().optional().describe("Also list courses hidden from the student"),
      },
      annotations: READ_ONLY,
    },
    ({ include_hidden }) =>
      guard(async () => {
        const courses = await moodle.call<Json[]>("core_enrol_get_users_courses", {
          userid: await moodle.userId(),
        });
        return courses
          .filter((c) => include_hidden || c.visible !== 0)
          .map((c) => ({
            id: c.id,
            name: c.fullname,
            shortname: c.shortname,
            start: iso(c.startdate),
            end: iso(c.enddate),
            last_access: iso(c.lastaccess),
            progress: c.progress ?? undefined,
            url: `${moodle.baseUrl}/course/view.php?id=${c.id}`,
          }))
          .sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
      }),
  );

  server.registerTool(
    "moodle_course_contents",
    {
      title: "Course sections and materials",
      description:
        "Lists a course's sections and the activities and files in each (slides, cases, readings, links, assignments). Returns file URLs for moodle_download_file.",
      inputSchema: {
        course_id: z.number().int().positive().describe("Course id from moodle_list_courses"),
        section: z.number().int().min(0).optional().describe("Only this section number (0 is the top section)"),
      },
      annotations: READ_ONLY,
    },
    ({ course_id, section }) =>
      guard(async () => {
        const sections = await moodle.call<Json[]>("core_course_get_contents", { courseid: course_id });
        return sections
          .filter((s) => section === undefined || s.section === section)
          .map((s) => ({
            section: s.section,
            name: s.name,
            summary: text(s.summary, 1500) || undefined,
            modules: (s.modules ?? []).map(moduleView),
          }));
      }),
  );

  server.registerTool(
    "moodle_download_file",
    {
      title: "Download a course file",
      description:
        "Saves one Moodle file to the user's disk and returns the local path. Takes a file URL from moodle_course_contents. Files that already exist are kept unless overwrite is set.",
      inputSchema: {
        file_url: z.string().url().describe("A pluginfile.php URL on the Moodle site"),
        dest_dir: z.string().optional().describe("Folder to save into. Default: ~/Downloads/moodle"),
        overwrite: z.boolean().optional().describe("Replace a file of the same name"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ file_url, dest_dir, overwrite }) => guard(() => moodle.download(file_url, dest_dir, overwrite ?? false)),
  );

  server.registerTool(
    "moodle_deadlines",
    {
      title: "Upcoming deadlines",
      description:
        "Lists dated actions across all courses (assignment due dates, quizzes closing and similar), soonest first.",
      inputSchema: {
        days_ahead: z.number().int().min(1).max(365).optional().describe("Look this many days ahead. Default 30"),
        days_back: z.number().int().min(0).max(90).optional().describe("Also include items due in the last N days. Default 0"),
        course_id: z.number().int().positive().optional().describe("Only this course"),
      },
      annotations: READ_ONLY,
    },
    ({ days_ahead, days_back, course_id }) =>
      guard(async () => {
        const now = Math.floor(Date.now() / 1000);
        const range = {
          timesortfrom: now - (days_back ?? 0) * 86400,
          timesortto: now + (days_ahead ?? 30) * 86400,
          limitnum: 50,
        };
        const res = course_id
          ? await moodle.call<Json>("core_calendar_get_action_events_by_course", { courseid: course_id, ...range })
          : await moodle.call<Json>("core_calendar_get_action_events_by_timesort", range);
        return (res.events ?? []).map((e: Json) => ({
          due: iso(e.timesort),
          name: e.name,
          course: e.course ? { id: e.course.id, name: e.course.fullname } : undefined,
          type: e.modulename,
          action: e.action?.name,
          overdue: e.overdue || undefined,
          url: e.action?.url ?? e.url,
        }));
      }),
  );

  server.registerTool(
    "moodle_assignments",
    {
      title: "Assignments",
      description: "Lists assignments with their instructions, opening date, due date and cut-off date.",
      inputSchema: {
        course_id: z.number().int().positive().optional().describe("Only this course. Default: all my courses"),
        include_instructions: z.boolean().optional().describe("Include the assignment text. Default true"),
      },
      annotations: READ_ONLY,
    },
    ({ course_id, include_instructions }) =>
      guard(async () => {
        const res = await moodle.call<Json>("mod_assign_get_assignments", course_id ? { courseids: [course_id] } : {});
        return (res.courses ?? []).flatMap((c: Json) =>
          (c.assignments ?? []).map((a: Json) => ({
            id: a.id,
            cmid: a.cmid,
            course: { id: c.id, name: c.fullname },
            name: a.name,
            opens: iso(a.allowsubmissionsfromdate),
            due: iso(a.duedate),
            cutoff: iso(a.cutoffdate),
            team_submission: a.teamsubmission ? true : undefined,
            instructions: include_instructions === false ? undefined : text(a.intro, 6000) || undefined,
            attachments: (a.introattachments ?? []).map((f: Json) => ({
              name: f.filename,
              url: stripToken(f.fileurl),
              bytes: f.filesize,
            })),
            url: `${moodle.baseUrl}/mod/assign/view.php?id=${a.cmid}`,
          })),
        );
      }),
  );

  server.registerTool(
    "moodle_forums",
    {
      title: "Forums in a course",
      description:
        "Lists the forums of a course. The forum of type 'news' holds the professor's announcements. Use the forum id with moodle_forum_discussions.",
      inputSchema: { course_id: z.number().int().positive().describe("Course id from moodle_list_courses") },
      annotations: READ_ONLY,
    },
    ({ course_id }) =>
      guard(async () => {
        const forums = await moodle.call<Json[]>("mod_forum_get_forums_by_courses", { courseids: [course_id] });
        return forums.map((f) => ({
          id: f.id,
          name: f.name,
          type: f.type,
          description: text(f.intro, 800) || undefined,
          discussions: f.numdiscussions,
        }));
      }),
  );

  server.registerTool(
    "moodle_forum_discussions",
    {
      title: "Discussions in a forum",
      description: "Lists the most recent discussions of a forum, each with its first post.",
      inputSchema: {
        forum_id: z.number().int().positive().describe("Forum id from moodle_forums"),
        limit: z.number().int().min(1).max(50).optional().describe("How many discussions. Default 10"),
      },
      annotations: READ_ONLY,
    },
    ({ forum_id, limit }) =>
      guard(async () => {
        const res = await moodle.call<Json>("mod_forum_get_forum_discussions", {
          forumid: forum_id,
          sortorder: -1,
          page: 0,
          perpage: limit ?? 10,
        });
        return (res.discussions ?? []).map((d: Json) => ({
          discussion_id: d.discussion,
          subject: d.subject ?? d.name,
          author: d.userfullname,
          created: iso(d.created),
          modified: iso(d.timemodified ?? d.modified),
          replies: d.numreplies,
          pinned: d.pinned || undefined,
          message: text(d.message, 3000),
        }));
      }),
  );

  server.registerTool(
    "moodle_discussion_posts",
    {
      title: "Posts in a discussion",
      description: "Reads every post of one forum discussion, oldest first.",
      inputSchema: { discussion_id: z.number().int().positive().describe("discussion_id from moodle_forum_discussions") },
      annotations: READ_ONLY,
    },
    ({ discussion_id }) =>
      guard(async () => {
        const res = await moodle.call<Json>("mod_forum_get_discussion_posts", {
          discussionid: discussion_id,
          sortby: "created",
          sortdirection: "ASC",
        });
        return (res.posts ?? []).map((p: Json) => ({
          id: p.id,
          reply_to: p.parentid || undefined,
          subject: p.subject,
          author: p.author?.fullname,
          created: iso(p.timecreated),
          message: text(p.message, 6000),
          attachments: (p.attachments ?? []).map((f: Json) => ({ name: f.filename, url: stripToken(f.fileurl ?? f.url) })),
        }));
      }),
  );

  server.registerTool(
    "moodle_grades",
    {
      title: "My grades",
      description:
        "Without course_id, shows the overall grade of each course. With course_id, shows every graded item of that course with feedback.",
      inputSchema: { course_id: z.number().int().positive().optional().describe("Course id for the item-level report") },
      annotations: READ_ONLY,
    },
    ({ course_id }) =>
      guard(async () => {
        const userid = await moodle.userId();
        if (!course_id) {
          const res = await moodle.call<Json>("gradereport_overview_get_course_grades", { userid });
          return (res.grades ?? []).map((g: Json) => ({ course_id: g.courseid, grade: g.grade, rank: g.rank ?? undefined }));
        }
        // The grade items function leaves category totals unnamed; the table has every label.
        const res = await moodle.call<Json>("gradereport_user_get_grades_table", { courseid: course_id, userid });
        const rows: Json[] = res.tables?.[0]?.tabledata ?? [];
        return rows.filter((r) => r.grade && r.itemname).map(gradeRow);
      }),
  );

  server.registerTool(
    "moodle_call",
    {
      title: "Call another read function",
      description:
        "Calls a Moodle web service function that has no dedicated tool. Only read functions are accepted (names containing _get_, _search_ or _list_). See moodle_whoami with list_functions for what the site allows.",
      inputSchema: {
        function: z.string().describe("Function name, for example mod_resource_get_resources_by_courses"),
        params: z.record(z.string(), z.any()).optional().describe("Arguments as a JSON object; arrays and nested objects are allowed"),
      },
      annotations: READ_ONLY,
    },
    ({ function: fn, params }) =>
      guard(async () => {
        if (!isReadFunction(fn)) {
          throw new Error(`"${fn}" is not a read function. This server only calls functions named *_get_*, *_search_* or *_list_*.`);
        }
        const allowed = (await moodle.site()).functions.some((f) => f.name === fn);
        if (!allowed) throw new Error(`"${fn}" is not available on this site for your account.`);
        return moodle.call(fn, (params ?? {}) as Params);
      }),
  );

  return server;
}
