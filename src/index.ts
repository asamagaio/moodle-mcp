#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { baseUrl, readToken } from "./config.js";
import { MoodleClient } from "./moodle.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const base = baseUrl();
  // The token is read on each call, so `npm run login` takes effect without a restart.
  const moodle = new MoodleClient(base, () => readToken(base));
  const server = createServer(moodle);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`moodle-mcp ready for ${base}\n`);
}

main().catch((err) => {
  process.stderr.write(`moodle-mcp failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
