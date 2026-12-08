import { storeToken, WS_SERVICE } from "./config.js";
import { MoodleClient, MoodleError, type SiteInfo } from "./moodle.js";

export type SignIn = (base: string, username: string, password: string) => Promise<SiteInfo>;

/**
 * Exchanges a username and password for a web service token, stores only the
 * token in the Keychain and returns who it belongs to. The password is used
 * for this one request and is not kept.
 */
export const signIn: SignIn = async (base, username, password) => {
  const res = await fetch(`${base}/login/token.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password, service: WS_SERVICE }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string; errorcode?: string };
  if (!data.token) {
    throw new MoodleError(data.errorcode ?? "login", data.error ?? `Moodle did not return a token (HTTP ${res.status}).`);
  }
  const token = data.token;
  const site = await new MoodleClient(base, async () => token).site();
  await storeToken(base, token);
  return site;
};
