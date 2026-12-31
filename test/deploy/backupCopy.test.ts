import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  applyCopy,
  copyPlan,
  makeClientAssertion,
  readCertificates,
  readCopyState,
  sealArgs,
  systemIo,
} from "../../deploy/systemd/backup-copy.mjs";
import type { CopyIo, CopyPlan } from "../../deploy/systemd/backup-copy.mjs";

const TENANT = "11111111-1111-4111-8111-111111111111";
const CLIENT = "22222222-2222-4222-8222-222222222222";
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const TARGET = "https://example.blob.core.windows.net/nightly";
const DUMP = "hail-20261229T010203Z.dump";
const openssl = (...args: string[]) => spawnSync("openssl", args, { stdio: "ignore" }).status;
const cannot =
  process.platform === "win32" || openssl("version") !== 0
    ? "needs POSIX file modes and the openssl program"
    : false;

const environment = (root: string): Record<string, string | undefined> => ({
  HAIL_BACKUP_DIR: path.join(root, "dumps"),
  HAIL_BACKUP_COPY_URL: TARGET,
  HAIL_BACKUP_COPY_TENANT: TENANT,
  HAIL_BACKUP_COPY_CLIENT: CLIENT,
  HAIL_BACKUP_COPY_SIGNIN: path.join(root, "keys", "signin.pem"),
  HAIL_BACKUP_COPY_SEAL_TO: path.join(root, "keys", "seal.pem"),
  HAIL_BACKUP_MIN_FREE_DISK: "1B",
  PATH: process.env["PATH"],
  HAIL_DATABASE_URL: "postgres://db.example.test/hail",
});

function planOf(env: Record<string, string | undefined>): CopyPlan {
  const plan = copyPlan(env);
  assert.ok("dir" in plan);
  return plan;
}

describe("settings of the encrypted backup copy", () => {
  it("is off without a target, and refuses a wrong setting without repeating it", () => {
    assert.deepEqual(copyPlan({}), { off: true });
    assert.deepEqual(copyPlan({ HAIL_BACKUP_COPY_URL: "" }), { off: true });
    const wrong: Record<string, string | undefined>[] = [
      ...[
        "http://example.invalid/a",
        ["https://user", "example.invalid/a"].join("@"),
        "https://example.invalid",
        "https://example.invalid/a/b",
        "https://example.invalid/a?private=1",
        "https://example.invalid/a#private",
        "https://example.invalid:8443/a",
        "not a url",
      ].map((url) => ({ HAIL_BACKUP_COPY_URL: url })),
      ...["TENANT", "CLIENT", "SIGNIN", "SEAL_TO"].map((key) => ({
        [`HAIL_BACKUP_COPY_${key}`]: undefined,
      })),
      { HAIL_BACKUP_COPY_TENANT: "private" },
      { HAIL_BACKUP_DIR: "" },
      { HAIL_BACKUP_MIN_FREE_DISK: "private" },
    ];
    for (const values of wrong)
      assert.deepEqual(copyPlan({ ...environment("/x"), ...values }), { error: "settings" });
    const plan = planOf(environment("/x"));
    assert.deepEqual(Object.keys(plan.childEnv), ["PATH"], "openssl gets no database address");
  });

  it("reads only a well-formed record", () => {
    const good = {
      version: 1,
      dump: DUMP,
      copiedAt: "2026-12-29T01:03:00.000Z",
      bytes: 5,
      signInEnds: "2027-12-29T00:00:00.000Z",
    };
    assert.deepEqual(readCopyState(JSON.stringify(good)), good);
    for (const part of [
      { version: 2 },
      { dump: "../../x" },
      { copiedAt: "no" },
      { bytes: -1 },
      { signInEnds: 3 },
    ])
      assert.equal(readCopyState(JSON.stringify({ ...good, ...part })), null);
    assert.equal(readCopyState("{"), null);
  });
});

describe("one run of the encrypted backup copy", { skip: cannot }, () => {
  let root = "";
  let content: Buffer;
  const file = (...parts: string[]) => path.join(root, ...parts);
  const make = (name: string, bits: string) => {
    const [key, cert] = [file("keys", `${name}-key.pem`), file("keys", `${name}.crt`)];
    const subject = ["-subj", `/CN=invented ${name}`, "-days", "30"];
    const args = ["req", "-x509", "-newkey", bits, "-nodes", "-keyout", key, "-out", cert];
    assert.equal(openssl(...args, ...subject), 0);
  };
  const joined = async (...names: string[]) =>
    Buffer.concat(await Promise.all(names.map((name) => readFile(file("keys", name)))));

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hail-copy-"));
    await mkdir(file("keys"));
    make("signin", "rsa:2048");
    make("seal", "rsa:3072");
    make("short", "rsa:2048");
    await writeFile(file("keys", "signin.pem"), await joined("signin.crt", "signin-key.pem"));
    await writeFile(file("keys", "seal.pem"), await joined("seal.crt"));
    // Hail's user may read this directory and not write to it.
    await chmod(file("keys"), 0o500);
    content = Buffer.concat([Buffer.from("PGDMP\r\n\n\r invented "), randomBytes(300_000)]);
  });
  after(async () => {
    await chmod(file("keys"), 0o700);
    await rm(root, { recursive: true, force: true });
  });

  interface Put {
    readonly url: string;
    readonly headers: IncomingHttpHeaders;
    readonly body: Buffer;
  }
  type Answer = readonly [status: number, headers?: Record<string, string>];

  /** The real files and the real upload, sent to a server on this machine instead of the vendors. */
  async function run(
    answer: (put: Put, count: number) => Answer,
    options: { signIn?: number; io?: Partial<CopyIo>; env?: Record<string, string> } = {},
  ) {
    const puts: Put[] = [];
    const said: string[] = [];
    const waits: number[] = [];
    let signIns = 0;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        if (request.method === "POST") {
          signIns += 1;
          const form = new URLSearchParams(body.toString());
          assert.equal(form.get("grant_type"), "client_credentials");
          assert.equal(form.get("scope"), "https://storage.azure.com/.default");
          assert.equal(form.get("client_id"), CLIENT);
          response.writeHead(options.signIn ?? 200).end('{"access_token":"invented"}');
          return;
        }
        assert.equal(request.method, "PUT");
        const put = { url: request.url ?? "", headers: request.headers, body };
        puts.push(put);
        const [status, headers] = answer(put, puts.length);
        response.writeHead(status, headers).end("private words of the vendor");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const local = `http://127.0.0.1:${String(address.port)}`;
    try {
      const real = systemIo();
      const ok = await applyCopy(planOf({ ...environment(root), ...options.env }), {
        ...real,
        print: (line) => said.push(line),
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
        fetch: (url, init) => {
          assert.ok(url === TOKEN_URL || url.startsWith(`${TARGET}/`), url);
          return real.fetch(`${local}${new URL(url).pathname}`, init);
        },
        ...options.io,
      });
      return { ok, puts, said, waits, signIns };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const fresh = async () => {
    await rm(file("dumps"), { recursive: true, force: true });
    await mkdir(file("dumps"));
    await writeFile(file("dumps", "hail-20261228T010203Z.dump"), "older");
    await writeFile(file("dumps", DUMP), content);
    await writeFile(file("dumps", "hail-copy-left.tmp"), "left over");
  };
  const intact = async (extra: readonly string[] = []) => {
    const names = await readdir(file("dumps"));
    assert.deepEqual(names.sort(), [...extra, "hail-20261228T010203Z.dump", DUMP].sort());
    assert.deepEqual(await readFile(file("dumps", DUMP)), content);
  };
  const accept = (put: Put): Answer => [
    201,
    { "content-md5": createHash("md5").update(put.body).digest("base64") },
  ];

  it("sends the newest dump sealed, in one request, and only the other key opens it", async () => {
    await fresh();
    const { ok, puts, said } = await run(accept);
    assert.equal(ok, true, said.join("\n"));
    assert.deepEqual(said, []);
    const [put] = puts;
    assert.ok(put !== undefined && puts.length === 1);
    assert.match(put.url, /^\/nightly\/hail-20261229T010203Z-[\da-f]{8}\.dump\.cms$/u);
    assert.equal(put.headers["content-length"], String(put.body.length));
    assert.equal(put.headers["transfer-encoding"], undefined);
    assert.equal(put.headers["x-ms-blob-type"], "BlockBlob");
    assert.equal(put.headers["if-none-match"], "*");
    assert.equal(put.headers.authorization, "Bearer invented");
    assert.equal(put.body.includes(content.subarray(30, 60)), false);
    await intact(["copy-state.json"]);
    const state = readCopyState(await readFile(file("dumps", "copy-state.json"), "utf8"));
    assert.equal(state?.dump, DUMP);
    assert.equal(state.bytes, put.body.length);
    assert.equal((await stat(file("dumps", "copy-state.json"))).mode & 0o777, 0o600);

    await writeFile(file("sealed"), put.body);
    const open = (key: string, sealed = "sealed") =>
      openssl(
        ...["cms", "-decrypt", "-binary", "-inform", "DER", "-in", file(sealed)],
        ...["-inkey", file("keys", key), "-out", file("opened")],
      );
    assert.equal(open("seal-key.pem"), 0);
    assert.deepEqual(await readFile(file("opened")), content);
    assert.notEqual(open("signin-key.pem"), 0);
    const changed = Buffer.from(put.body);
    changed.writeUInt8(changed.readUInt8(200_000) ^ 1, 200_000);
    await writeFile(file("changed"), changed);
    assert.notEqual(open("seal-key.pem", "changed"), 0, "a changed copy is noticed");

    const again = await run(accept);
    assert.equal(again.ok, true);
    assert.equal(again.signIns + again.puts.length, 0, "the same dump is not sent twice");
  });

  it("does not let a dump from a wrong clock hide the newer ones", async () => {
    await fresh();
    await writeFile(file("dumps", "hail-20991231T000000Z.dump"), "from a wrong clock");
    const { ok, puts } = await run(accept);
    assert.equal(ok, true);
    assert.match(puts[0]?.url ?? "", /hail-20261229T010203Z/u);
  });

  it("believes only a 201 that names the same checksum", async () => {
    for (const headers of [{}, { "content-md5": "wrong" }]) {
      await fresh();
      const { ok, puts, said } = await run(() => [201, headers]);
      assert.equal(ok, false);
      assert.equal(puts.length, 1);
      assert.deepEqual(said, ["hail backup copy: upload failed (201)"]);
      await intact();
    }
  });

  it("tries three times at most, each time under a new name", async () => {
    await fresh();
    const answers: Answer[] = [[503], [403, { "x-ms-error-code": "UnauthorizedBlobOverwrite" }]];
    const good = await run((put, count) => answers[count - 1] ?? accept(put));
    assert.equal(good.ok, true);
    assert.equal(new Set(good.puts.map((put) => put.url)).size, 3);
    assert.deepEqual(good.waits, [10_000, 60_000]);
    await fresh();
    const bad = await run(() => [500, { "x-ms-error-code": "private words" }]);
    assert.equal(bad.ok, false);
    assert.equal(bad.puts.length, 3);
    assert.deepEqual(bad.said, ["hail backup copy: upload failed (500)"]);
    await intact();
  });

  it("stops at once when it is not allowed, and says what failed", async () => {
    const denied = { "x-ms-error-code": "AuthorizationFailure" };
    await fresh();
    const upload = await run(() => [403, denied]);
    assert.equal(upload.puts.length, 1);
    assert.deepEqual(upload.said, ["hail backup copy: upload failed (403 AuthorizationFailure)"]);
    await intact();
    const signIn = await run(accept, { signIn: 401 });
    assert.equal(signIn.puts.length, 0);
    assert.deepEqual(signIn.said, ["hail backup copy: sign-in failed (401)"]);
    const seal = await run(accept, { io: { spawn: () => Promise.resolve(1) } });
    assert.equal(seal.signIns, 0);
    assert.deepEqual(seal.said, ["hail backup copy: sealing the dump failed"]);
    const space = await run(accept, { io: { freeBytes: () => Promise.resolve(1) } });
    assert.deepEqual(space.said, ["hail backup copy: not enough free space"]);
    const record = await run(accept, { io: { atomicState: () => Promise.reject(new Error()) } });
    assert.equal(record.ok, false);
    assert.match(record.said[0] ?? "", /its record could not be saved/u);
    await intact();
    await rm(file("dumps", DUMP));
    await rm(file("dumps", "hail-20261228T010203Z.dump"));
    const none = await run(accept);
    assert.deepEqual(none.said, ["hail backup copy: no finished dump is available"]);
  });

  it("refuses keys that would let this machine open the copies, or that are too weak", async () => {
    const signIn = await joined("signin.pem");
    assert.ok(readCertificates(signIn, await joined("seal.pem")));
    assert.equal(readCertificates(signIn, await joined("seal.crt", "seal-key.pem")), null);
    assert.equal(readCertificates(signIn, await joined("signin.crt")), null);
    assert.equal(readCertificates(signIn, await joined("short.crt")), null);
    const mixed = await joined("signin.crt", "short-key.pem");
    assert.equal(readCertificates(mixed, await joined("seal.pem")), null);
    assert.equal(readCertificates(await joined("signin.crt"), await joined("seal.pem")), null);
  });

  it("signs in with a short-lived PS256 statement about this certificate", async () => {
    const pem = await joined("signin.pem");
    const certs = readCertificates(pem, await joined("seal.pem"));
    assert.ok(certs !== null);
    const signed = makeClientAssertion(planOf(environment(root)), certs.signInDer, pem, 1000);
    const [head = "", claims = "", signature = ""] = signed.split(".");
    const parsed = (text: string): unknown =>
      JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    const thumb = createHash("sha256").update(certs.signInDer).digest("base64url");
    assert.deepEqual(parsed(head), { alg: "PS256", typ: "JWT", "x5t#S256": thumb });
    const { jti, ...rest } = parsed(claims) as Record<string, unknown>;
    assert.equal(typeof jti, "string");
    const times = { iat: 1000, nbf: 1000, exp: 1300 };
    assert.deepEqual(rest, { aud: TOKEN_URL, iss: CLIENT, sub: CLIENT, ...times });
    const key = { key: createPublicKey(pem), padding: 6, saltLength: 32 };
    const good = verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      key,
      Buffer.from(signature, "base64url"),
    );
    assert.equal(good, true);
    assert.equal(sealArgs("in", "out", "cert").includes("-aes-256-gcm"), true);
  });
});
