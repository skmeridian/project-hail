#!/usr/bin/env node
/** Encrypted, append-only copy of the newest finished nightly dump. */
import {
  X509Certificate,
  createHash,
  createPrivateKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { Buffer } from "node:buffer";
import {
  chmod,
  open,
  readFile,
  readdir,
  rename,
  stat,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { URL, URLSearchParams, pathToFileURL } from "node:url";

const DUMP = /^hail-\d{8}T\d{6}Z\.dump$/u;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const LIMIT = 5000 * 1024 ** 2;
const SAFE = Object.freeze({
  settings: "hail backup copy: settings are invalid",
  dump: "hail backup copy: no finished dump is available",
  space: "hail backup copy: not enough free space",
  seal: "hail backup copy: sealing the dump failed",
  sign: "hail backup copy: sign-in failed",
  upload: "hail backup copy: upload failed",
  state: "hail backup copy: the copy was made, but its record could not be saved",
  files: "hail backup copy: the backup directory could not be read",
});

export function readCopyState(text) {
  try {
    const value = JSON.parse(text);
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      value.version !== 1 ||
      typeof value.dump !== "string" ||
      !DUMP.test(value.dump) ||
      typeof value.copiedAt !== "string" ||
      !Number.isFinite(Date.parse(value.copiedAt)) ||
      new Date(value.copiedAt).toISOString() !== value.copiedAt ||
      typeof value.bytes !== "number" ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes <= 0 ||
      typeof value.signInEnds !== "string" ||
      !Number.isFinite(Date.parse(value.signInEnds))
    )
      return null;
    const { dump, copiedAt, bytes, signInEnds } = value;
    return { version: 1, dump, copiedAt, bytes, signInEnds };
  } catch {
    return null;
  }
}

export function copyPlan(env) {
  const urlText = env.HAIL_BACKUP_COPY_URL;
  if (urlText === undefined || urlText === "") return { off: true };
  let url;
  try {
    url = new URL(urlText);
  } catch {
    return { error: "settings" };
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[^/]+\/$/u.test(`${url.pathname}/`) ||
    url.pathname.split("/").filter(Boolean).length !== 1 ||
    url.port
  )
    return { error: "settings" };
  const dir = env.HAIL_BACKUP_DIR;
  const tenant = env.HAIL_BACKUP_COPY_TENANT;
  const client = env.HAIL_BACKUP_COPY_CLIENT;
  const signin = env.HAIL_BACKUP_COPY_SIGNIN;
  const seal = env.HAIL_BACKUP_COPY_SEAL_TO;
  if (!dir || !tenant || !UUID.test(tenant) || !client || !UUID.test(client) || !signin || !seal)
    return { error: "settings" };
  const minFree = env.HAIL_BACKUP_MIN_FREE_DISK;
  if (minFree !== undefined && minFree !== "" && !/^\d+(?:B|KB|MB|GB|TB)?$/iu.test(minFree.trim()))
    return { error: "settings" };
  return {
    dir,
    url: url.origin + url.pathname.replace(/\/$/u, ""),
    tenant,
    client,
    signin,
    seal,
    minFree,
    childEnv: Object.fromEntries(
      ["PATH", "HOME", "LANG"].flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
    ),
  };
}

function sizeValue(raw) {
  if (!raw) return 2 * 1024 ** 3;
  const match = /^(\d+)(B|KB|MB|GB|TB)?$/iu.exec(raw.trim());
  if (!match) return Number.POSITIVE_INFINITY;
  return (
    Number(match[1]) *
    { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[(match[2] ?? "B").toUpperCase()]
  );
}

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
export function makeClientAssertion(plan, certDer, keyPem, now) {
  const header = {
    alg: "PS256",
    typ: "JWT",
    "x5t#S256": b64url(createHash("sha256").update(certDer).digest()),
  };
  const aud = `https://login.microsoftonline.com/${plan.tenant}/oauth2/v2.0/token`;
  const payload = {
    aud,
    iss: plan.client,
    sub: plan.client,
    jti: randomUUID(),
    iat: now,
    nbf: now,
    exp: now + 300,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = createPrivateKey(keyPem);
  return `${input}.${b64url(cryptoSign("sha256", Buffer.from(input), { key, padding: 6, saltLength: 32 }))}`;
}

/** The one command that seals a dump. Only the private key of `cert` opens the result. */
export function sealArgs(input, output, cert) {
  return [
    ...["openssl", "cms", "-encrypt", "-binary", "-stream", "-outform", "DER", "-aes-256-gcm"],
    ...["-in", input, "-out", output, "-recip", cert, "-keyopt", "rsa_padding_mode:oaep"],
  ];
}

/**
 * The two certificates, or null when they must not be used: this machine must
 * not hold the key that opens the copies, and the sign-in key must fit.
 */
export function readCertificates(signInPem, sealPem) {
  try {
    if (/PRIVATE KEY-----/u.test(sealPem.toString("latin1"))) return null;
    const signIn = new X509Certificate(signInPem);
    const seal = new X509Certificate(sealPem);
    const key = seal.publicKey;
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 3072)
      return null;
    if (seal.publicKey.equals(signIn.publicKey)) return null;
    if (!signIn.checkPrivateKey(createPrivateKey(signInPem))) return null;
    return { signInDer: signIn.raw, signInEnds: new Date(signIn.validTo).toISOString() };
  } catch {
    return null;
  }
}

async function digestFile(file, stream) {
  const hash = createHash("md5");
  let bytes = 0;
  for await (const chunk of stream(file)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { md5: hash.digest("base64"), bytes };
}

async function boundedText(response, max) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw Error();
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      await reader.cancel();
      throw Error();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function applyCopy(plan, io) {
  if ("off" in plan) {
    io.print("hail backup copy: no target is set");
    return true;
  }
  const fail = (kind, detail = "") => {
    io.print(`${SAFE[kind]}${detail}`);
    return false;
  };
  let names;
  try {
    names = await io.readdir(plan.dir);
  } catch {
    return fail("files");
  }
  // A dump named for a later time comes from a clock that was wrong; it must not hide newer ones.
  const stamp = new Date(io.now()).toISOString().replace(/[-:]|\.\d{3}/gu, "");
  const dumps = names.filter((name) => DUMP.test(name) && name <= `hail-${stamp}.dump`).sort();
  const dump = dumps.at(-1);
  if (!dump) return fail("dump");
  const dumpPath = path.join(plan.dir, dump);
  let temp;
  let stage = "files";
  try {
    for (const name of names)
      if (/^(?:hail-copy-.*|copy-state\.json\.[\da-f-]+)\.tmp$/u.test(name))
        await io.unlink(path.join(plan.dir, name)).catch(() => undefined);
    const state = readCopyState(
      await io.readText(path.join(plan.dir, "copy-state.json")).catch(() => ""),
    );
    if (state?.dump === dump) return true;
    const dumpBytes = await io.size(dumpPath);
    const free = await io.freeBytes(plan.dir);
    const needed =
      dumpBytes + Math.max(64 * 1024 ** 2, Math.ceil(dumpBytes * 0.2)) + sizeValue(plan.minFree);
    if (free < needed) return fail("space");
    stage = "settings";
    const signInPem = await io.readFile(plan.signin);
    const certs = readCertificates(signInPem, await io.readFile(plan.seal));
    if (certs === null) return fail("settings");
    stage = "seal";
    temp = path.join(plan.dir, `hail-copy-${randomUUID()}.tmp`);
    const argv = sealArgs(dumpPath, temp, plan.seal);
    if ((await io.spawn(argv, plan.childEnv)) !== 0) return fail("seal");
    await io.chmod(temp, 0o600);
    const sealed = await digestFile(temp, io.stream);
    if (sealed.bytes === 0 || sealed.bytes > LIMIT) return fail("seal");
    stage = "sign";
    let token;
    try {
      const jwt = makeClientAssertion(
        plan,
        certs.signInDer,
        signInPem,
        Math.floor(io.now() / 1000),
      );
      const form = new URLSearchParams({
        client_id: plan.client,
        scope: "https://storage.azure.com/.default",
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: jwt,
        grant_type: "client_credentials",
      });
      const response = await io.fetch(
        `https://login.microsoftonline.com/${plan.tenant}/oauth2/v2.0/token`,
        {
          method: "POST",
          body: form,
          redirect: "manual",
          signal: globalThis.AbortSignal.timeout(30_000),
        },
      );
      const body = await boundedText(response, 65536);
      if (!response.ok) return fail("sign", ` (${response.status})`);
      const parsed = JSON.parse(body);
      if (typeof parsed.access_token !== "string" || parsed.access_token.length > 16384)
        return fail("sign", ` (${response.status})`);
      token = parsed.access_token;
    } catch {
      return fail("sign");
    }
    stage = "upload";
    const wait = [0, 10000, 60000];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (wait[attempt]) await io.sleep(wait[attempt]);
      const blob = `${plan.url}/${dump.slice(0, -5)}-${randomBytes(4).toString("hex")}.dump.cms`;
      let response;
      try {
        response = await io.fetch(blob, {
          method: "PUT",
          body: io.stream(temp),
          duplex: "half",
          redirect: "manual",
          signal: globalThis.AbortSignal.timeout(30 * 60 * 1000),
          headers: {
            Authorization: `Bearer ${token}`,
            "x-ms-date": new Date(io.now()).toUTCString(),
            "x-ms-version": "2023-11-03",
            "x-ms-blob-type": "BlockBlob",
            "Content-Type": "application/octet-stream",
            "Content-Length": String(sealed.bytes),
            "Content-MD5": sealed.md5,
            "If-None-Match": "*",
          },
        });
      } catch {
        if (attempt < 2) continue;
        return fail("upload");
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 201) {
        if (response.headers.get("content-md5") !== sealed.md5) return fail("upload", " (201)");
        const saved = JSON.stringify({
          version: 1,
          dump,
          copiedAt: new Date(io.now()).toISOString(),
          bytes: sealed.bytes,
          signInEnds: certs.signInEnds,
        });
        stage = "state";
        await io.atomicState(path.join(plan.dir, "copy-state.json"), saved);
        return true;
      }
      const code = response.headers.get("x-ms-error-code") ?? "";
      const retry =
        [408, 409, 429].includes(response.status) ||
        response.status >= 500 ||
        (response.status === 400 && code === "Md5Mismatch") ||
        (response.status === 403 && code === "UnauthorizedBlobOverwrite");
      if (retry && attempt < 2) continue;
      const suffix = ` (${response.status}${/^[A-Za-z]{1,64}$/u.test(code) ? ` ${code}` : ""})`;
      return fail("upload", suffix);
    }
    return fail("upload");
  } catch {
    return fail(stage);
  } finally {
    if (temp) await io.unlink(temp).catch(() => undefined);
  }
}

function spawnOpenSsl(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
      env,
    });
    const timer = setTimeout(
      () => {
        child.kill("SIGKILL");
        resolve(124);
      },
      30 * 60 * 1000,
    );
    child.on("error", () => {
      clearTimeout(timer);
      resolve(1);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

/** The real files, program and network. */
export function systemIo() {
  return {
    print: (line) => console.error(line),
    readdir,
    size: async (file) => (await stat(file)).size,
    freeBytes: async (dir) => {
      const space = await statfs(dir);
      return Number(space.bavail) * Number(space.bsize);
    },
    unlink,
    readFile,
    readText: async (file) => readFile(file, "utf8"),
    spawn: spawnOpenSsl,
    chmod,
    fetch: globalThis.fetch,
    stream: createReadStream,
    now: Date.now,
    sleep: (ms) => delay(ms),
    atomicState: async (file, text) => {
      const tempPath = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tempPath, text, { mode: 0o600, flag: "wx" });
        const handle = await open(tempPath, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(tempPath, file);
        const dir = await open(path.dirname(file), "r");
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      } finally {
        await unlink(tempPath).catch(() => undefined);
      }
    },
  };
}

async function main() {
  process.umask(0o077);
  const plan = copyPlan(process.env);
  if ("error" in plan) {
    console.error(SAFE.settings);
    process.exitCode = 1;
    return;
  }
  if (!(await applyCopy(plan, systemIo()))) process.exitCode = 1;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href)
  main().catch(() => {
    console.error("hail backup copy: the run failed");
    process.exitCode = 1;
  });
