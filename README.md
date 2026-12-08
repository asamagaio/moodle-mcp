# moodle-mcp

A read-only MCP server for a Moodle site. It lets an agent list courses, browse and download course
materials, check deadlines and assignments, read forums and announcements, and look up grades.

It talks to the Moodle web services API, the same one the official mobile app uses, so there is no
scraping. The default site is The Lisbon MBA (`https://elearning.thelisbonmba.com`); set `MOODLE_URL`
to use another one.

The server runs on each person's own computer and each person signs in with their own Moodle account.
Nothing is shared between users and there is no central server.

This is an unofficial project. It is not affiliated with Moodle or with The Lisbon MBA.

## Install

### Claude desktop app

Download `moodle-mcp.mcpb` from the [latest release](https://github.com/asamagaio/moodle-mcp/releases/latest),
open it (double-click, or Settings, Extensions) and confirm the Moodle address.

### Claude Code

```bash
git clone https://github.com/asamagaio/moodle-mcp.git
cd moodle-mcp
npm install
claude mcp add moodle --scope user -- node "$(pwd)/dist/index.js"
```

`npm install` also compiles the server into `dist/`. Node 20 or later is required.

## Sign in

Ask Claude anything about Moodle. When there is no token yet, Claude calls `moodle_login`, which opens
a sign-in page in the browser. The page is served by this server on `127.0.0.1`, so the username and
password are typed into the browser and never pass through the conversation or the model.

The password is sent once to the Moodle site to obtain a web service token. Only the token is stored:
in the Keychain on macOS, and in a private file elsewhere (`~/.config/moodle-mcp/` on Linux,
`%APPDATA%\moodle-mcp\` on Windows).

The same sign-in is available from a terminal:

```bash
npm run login:web   # browser page
npm run login       # prompts in the terminal
npm run logout      # removes the stored token
```

## Tools

| Tool | What it does |
| --- | --- |
| `moodle_login` | Opens the local sign-in page and waits for the user to finish |
| `moodle_whoami` | Site, user and the list of functions the site allows |
| `moodle_list_courses` | Courses the user is enrolled in |
| `moodle_course_contents` | Sections, activities and files of a course |
| `moodle_download_file` | Saves a course file to disk (default `~/Downloads/moodle`) |
| `moodle_deadlines` | Dated actions across courses, soonest first |
| `moodle_assignments` | Assignments with instructions and dates |
| `moodle_forums` | Forums of a course, including the announcements forum |
| `moodle_forum_discussions` | Recent discussions of a forum |
| `moodle_discussion_posts` | All posts of a discussion |
| `moodle_grades` | Course totals, or the graded items of one course |
| `moodle_call` | Any other read function the site exposes |

## Safety

The token can do whatever the account can, so the server limits itself:

- Every Moodle tool only reads. `moodle_download_file` writes to the local disk only, and
  `moodle_login` stores the token on the local computer only.
- `moodle_call` accepts only functions named `*_get_*`, `*_search_*` or `*_list_*`, and refuses the ones
  that return credentials (auto-login keys, QR login tokens).
- The token is sent in the request body, never in a URL, and is never included in tool output.
- Downloads are accepted only from the configured Moodle host.
- The sign-in page listens on `127.0.0.1` only, at a one-time unguessable address. It refuses requests
  for another host name or from another origin, allows five attempts and closes after one successful
  sign-in or five minutes.

## Configuration

| Variable | Purpose |
| --- | --- |
| `MOODLE_URL` | Moodle site address. Default: The Lisbon MBA |
| `MOODLE_TOKEN` | Use this token instead of the stored one |
| `MOODLE_MCP_HOME` | Folder for the token file, instead of the Keychain or the default folder |
| `MOODLE_MCP_NO_BROWSER` | Do not open the browser; `moodle_login` returns the address instead |

## Development

```bash
npm test
npm run typecheck
npm run pack        # builds moodle-mcp.mcpb
npm run inspector
```
