import type { SiteRequest, SiteResponse } from "../../../src/web/site.js";

type Handle = (request: SiteRequest) => Promise<SiteResponse>;

/** The first `name=value` of each cookie that an answer sets. */
export const cookiesOf = ({ headers }: SiteResponse): string[] =>
  [headers["set-cookie"] ?? []].flat().map((cookie) => cookie.split(";")[0] ?? "");

/** Starts a sign-in and gives the request with which the code host sends the person back. */
export async function comingBack(handle: Handle): Promise<SiteRequest> {
  const started = await handle({ method: "GET", path: "/sign-in", headers: {} });
  const state = new URL(String(started.headers["location"])).searchParams.get("state") ?? "";
  const query = new URLSearchParams({ state, code: "invented-code" }).toString();
  const cookie = cookiesOf(started).join("; ");
  return { method: "GET", path: "/callback", headers: { query, cookie } };
}

/** The session cookie of a whole sign-in. */
export async function signIn(handle: Handle): Promise<string> {
  const done = await handle(await comingBack(handle));
  return cookiesOf(done).at(-1) ?? "";
}

/** GitHub, as far as a sign-in needs it. */
export const githubFetch = (accountId: number) => (url: string) =>
  Promise.resolve({
    status: 200,
    headers: { forEach: () => undefined },
    text: () =>
      Promise.resolve(
        JSON.stringify(
          url.startsWith("https://github.com/login/oauth/access_token")
            ? { access_token: "invented" }
            : { id: accountId },
        ),
      ),
  });
