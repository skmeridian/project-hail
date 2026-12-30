# Cloudflare status site

This Worker accepts signed status reports and serves each signed-in GitHub account only the view assigned to that account. It keeps one report in a Durable Object and removes it 24 hours after arrival. With `HAIL_WEBSITE_CHANGES` it also keeps each change that a person made, with what they saw before and what became of it, for 30 days. A change is handed to Hail for at most one hour. Sign-in tokens are kept only in memory while a callback runs; one-use state markers are kept in the Durable Object until their ten minute expiry. The source report contains only the fields defined by `src/core/statusSnapshot.ts`.

Set these Worker secrets or variables by name:

| Name                                | Purpose                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `HAIL_WEBSITE_ORIGIN`               | The exact public HTTPS origin, without a trailing slash.                          |
| `HAIL_WEBSITE_PUSH_SECRET`          | Current report signing secret, at least 32 characters.                            |
| `HAIL_WEBSITE_PUSH_SECRET_NEXT`     | Optional second report secret during rotation.                                    |
| `HAIL_WEBSITE_SESSION_SECRET`       | Cookie signing secret, at least 32 characters, never the same as a report secret. |
| `HAIL_WEBSITE_GITHUB_CLIENT_ID`     | GitHub OAuth app client id.                                                       |
| `HAIL_WEBSITE_GITHUB_CLIENT_SECRET` | GitHub OAuth app client secret.                                                   |
| `HAIL_WEBSITE_ALERT_FROM`           | One sender address on the onboarded sending domain.                               |
| `HAIL_WEBSITE_ALERT_TO`             | One verified receiving address.                                                   |
| `HAIL_WEBSITE_APPS`                 | `on` lets readers connect a chat app. Anything else: no app.                      |
| `HAIL_WEBSITE_APP_ADDRESSES`        | Exact return addresses of apps that are not built in, with commas between them.   |
| `HAIL_WEBSITE_CHANGES`              | `on` lets people change settings here. Needs the key below.                       |
| `HAIL_WEBSITE_CHANGE_KEY`           | Secret: signs each change, `ed25519-private:` and 43 characters.                  |
| `HAIL_ALERT_MAIL`                   | Optional Cloudflare `send_email` binding for alerts.                              |

For changes make one key pair. The first line of this is the secret for the Worker, the second goes into Hail's settings file under `website.changes`:

```sh
node -e 'const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519"); const text = (key, type) => key.export({ format: "der", type }).subarray(-32).toString("base64url"); console.log(`ed25519-private:${text(privateKey, "pkcs8")}\ned25519-public:${text(publicKey, "spki")}`)'
```

Without a valid key nobody sees the settings pages, and reports arrive as before. At most 50 changes wait for Hail, and one account may ask for 20 in an hour.

With `HAIL_WEBSITE_APPS` set to `on`, readers can [connect Claude, Gemini or ChatGPT](../../docs/ask-hail.md). Those apps register themselves; answers go only to exact return addresses: those of Claude and one of ChatGPT, and those in `HAIL_WEBSITE_APP_ADDRESSES`. Gemini needs yours there, and [the log names it](../../docs/ask-hail.md#in-claude-gemini-or-chatgpt-on-the-phone-or-the-web). Never list an address that somebody sends you. Taking one off stops new connections, not those that exist. The site stores nothing of them but the ids of used codes, for at most 90 days. To end all connections at once, change `HAIL_WEBSITE_SESSION_SECRET`; that signs everybody out as well.

Create a GitHub OAuth app with the callback URL `<HAIL_WEBSITE_ORIGIN>/callback`. Request no scope. Sign-in reads the numeric account id from GitHub and does not retain the access token.

Install Wrangler as a local, pinned development tool before deploying. From this directory, run `wrangler secret put` for each secret setting and `wrangler deploy`. The manifest disables preview URLs and invocation logs. `HAIL_WEBSITE_ORIGIN` and the client id can be plain Worker variables; keep secrets in the Worker secret store.

### A mail when reports stop

Hail's own watcher runs on the same computer as Hail, so it is silent too when that computer is off. This Worker can tell one person instead. It counts from the last accepted report and writes after 15 minutes, or after five report intervals when that is longer. It writes again every 24 hours, at most seven times, and once more when reports come again. The mail names times only: no repository, no address and nothing out of a report.

1. In Cloudflare's Email Service, set up a domain for sending. It adds DNS records, among them a DMARC record with `p=reject` when the domain has none. Look at your existing mail setup first when the domain already sends mail elsewhere.
2. Verify the receiving address there. Mail to verified addresses is free on every plan.
3. Uncomment `send_email` in `wrangler.jsonc` and put the verified address in it.
4. Set `HAIL_WEBSITE_ALERT_FROM` and `HAIL_WEBSITE_ALERT_TO`, then deploy.
5. Stop `hail-publish.timer` for 20 minutes and see that the mail arrives. Start it again and wait for the second one.

Without all three settings no mail is sent and the site works as before. Before the first report there is no mail either.

To rotate the report secret, set `HAIL_WEBSITE_PUSH_SECRET_NEXT` to a new value, update the sender to use it, then move that value to `HAIL_WEBSITE_PUSH_SECRET` and remove the next setting after reports signed by the old value have stopped. The receiver accepts either usable value while both are set.

Who may look is part of each report. An account taken off the list loses its view with the next report. While no report arrives, for example because the sender is down, the last one and its list stay in force for up to 24 hours. To end that at once, delete `HAIL_WEBSITE_SESSION_SECRET`: the site then shows nobody anything, but still takes reports. Set a new value after the next report has arrived. A new value alone is not enough, because the account could sign in again and see the old report.

To take the site down, remove the Worker deployment and its Durable Object binding and delete the OAuth app. This also removes the stored report.

This Worker has never been run at Cloudflare. The tests use fake runtime objects and do not contact GitHub or Cloudflare. It was tried once by hand in the local simulator of Wrangler with invented data: reports, views, refusals and signing out in a browser. Signing in with GitHub and sending mail have not been tried.
