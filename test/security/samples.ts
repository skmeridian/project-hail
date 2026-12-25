/**
 * Secret-shaped test values, assembled at run time. No credential-format
 * string is ever written in this repository, so nothing here can be mistaken
 * for a real secret by a scanner or by a reader. All values are invented.
 */

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** A deterministic, well-mixed string of `length` characters from `alphabet`. */
export function filler(length: number, alphabet: string = ALPHABET, seed = 7): string {
  let state = seed;
  let out = "";
  for (let i = 0; i < length; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet.charAt(Math.floor(state / 65536) % alphabet.length);
  }
  return out;
}

const UPPER_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const j = (...parts: string[]): string => parts.join("");

/** One sample per rule: the line to scan and the secret part that must never be echoed. */
export interface Sample {
  readonly ruleId: string;
  readonly line: string;
  readonly secret: string;
}

function sample(ruleId: string, before: string, secret: string, after = ""): Sample {
  return { ruleId, line: j(before, secret, after), secret };
}

const jwtPart = (seed: number): string => j("ey", "J", filler(20, ALPHABET, seed));

export const SAMPLES: readonly Sample[] = [
  sample("private-key", "", j("-----BEGIN RSA ", "PRIVATE", " KEY-----")),
  sample("github-token", "value = ", j("gh", "p_", filler(36))),
  sample("github-token", "", j("github", "_pat_", filler(40))),
  sample("gitlab-token", "", j("gl", "pat-", filler(24))),
  sample("atlassian-token", "", j("AT", "ATT", filler(30))),
  sample("aws-access-key-id", "id: ", j("AK", "IA", filler(16, UPPER_DIGITS))),
  sample("storage-account-key", j("Account", "Key="), j(filler(86), "==")),
  sample("google-api-key", "", j("AI", "za", filler(35))),
  sample("slack-token", "", j("xo", "xb-", filler(24))),
  sample("npm-token", "", j("np", "m_", filler(36))),
  sample("payment-key", "", j("sk", "_live_", filler(24))),
  sample("model-api-key", "", j("s", "k-", filler(40))),
  sample("jwt", "", j(jwtPart(1), ".", jwtPart(2), ".", filler(30))),
  sample("authorization-header", j("Authorization: ", "Bearer "), filler(32)),
  sample("connection-string", "postgres://app:", j("pw", filler(12)), "@db.internal:5432/app"),
  sample("assigned-secret", 'client_secret = "', filler(32), '"'),
  sample("assigned-password", 'password: "', j("Tr0ub", filler(8)), '"'),
  sample("assigned-password", "DB_PASSWORD=", j("local-", filler(8))),
];

/** Wraps added lines in a minimal unified diff for one new file. */
export function diffAdding(path: string, lines: readonly string[], eol = "\n"): string {
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${String(lines.length)} @@`,
    ...lines.map((line) => `+${line}`),
    "",
  ].join(eol);
}
