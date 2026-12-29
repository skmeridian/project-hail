# Cloudflare status site

This Worker accepts signed status reports and serves each signed-in GitHub account only the view assigned to that account. It keeps one report in a Durable Object and removes it 24 hours after arrival. Sign-in tokens are kept only in memory while a callback runs; one-use state markers are kept in the Durable Object until their ten minute expiry. The source report contains only the fields defined by `src/core/statusSnapshot.ts`.

Set these Worker secrets or variables by name:

| Name                                | Purpose                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `HAIL_WEBSITE_ORIGIN`               | The exact public HTTPS origin, without a trailing slash.                          |
| `HAIL_WEBSITE_PUSH_SECRET`          | Current report signing secret, at least 32 characters.                            |
| `HAIL_WEBSITE_PUSH_SECRET_NEXT`     | Optional second report secret during rotation.                                    |
| `HAIL_WEBSITE_SESSION_SECRET`       | Cookie signing secret, at least 32 characters, never the same as a report secret. |
| `HAIL_WEBSITE_GITHUB_CLIENT_ID`     | GitHub OAuth app client id.                                                       |
| `HAIL_WEBSITE_GITHUB_CLIENT_SECRET` | GitHub OAuth app client secret.                                                   |

Create a GitHub OAuth app with the callback URL `<HAIL_WEBSITE_ORIGIN>/callback`. Request no scope. Sign-in reads the numeric account id from GitHub and does not retain the access token.

Install Wrangler as a local, pinned development tool before deploying. From this directory, run `wrangler secret put` for each secret setting and `wrangler deploy`. The manifest disables preview URLs and invocation logs. `HAIL_WEBSITE_ORIGIN` and the client id can be plain Worker variables; keep secrets in the Worker secret store.

To rotate the report secret, set `HAIL_WEBSITE_PUSH_SECRET_NEXT` to a new value, update the sender to use it, then move that value to `HAIL_WEBSITE_PUSH_SECRET` and remove the next setting after reports signed by the old value have stopped. The receiver accepts either usable value while both are set.

Who may look is part of each report. An account taken off the list loses its view with the next report. While no report arrives, for example because the sender is down, the last one and its list stay in force for up to 24 hours. To end that at once, delete `HAIL_WEBSITE_SESSION_SECRET`: the site then shows nobody anything, but still takes reports. Set a new value after the next report has arrived. A new value alone is not enough, because the account could sign in again and see the old report.

To take the site down, remove the Worker deployment and its Durable Object binding and delete the OAuth app. This also removes the stored report.

This Worker has never been uploaded anywhere. The tests use fake runtime objects and do not contact GitHub or Cloudflare. It was tried once by hand in the local simulator of Wrangler with invented data: reports, views, refusals and signing out in a browser. Signing in with GitHub has not been tried.
