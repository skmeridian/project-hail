// Checks for package.json, the lockfile and the package-manager settings. Pure: no IO.
import {
  BUILD_SCRIPT_ALLOW_LIST,
  EXOTIC_SOURCE,
  MIN_RELEASE_AGE_MINUTES,
  PINNED_PACKAGE,
  RUNTIME_ALLOW_LIST,
  finding,
  splitLines,
  topLevelSections,
  unquote,
  yamlLines,
} from "./shared.mjs";

function lineOf(text, needle) {
  const index = splitLines(text).findIndex((line) => line.includes(needle));
  return index === -1 ? 1 : index + 1;
}

/**
 * Checks package.json: runtime dependencies stay inside the allow-list, every
 * dependency comes from the registry, the package manager is pinned exactly,
 * and pnpm settings are not hidden in a `pnpm` field.
 */
export function checkPackageJson(file, text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return [finding(file, 1, "manifest", "package.json is not valid JSON")];
  }
  if (typeof manifest !== "object" || manifest === null)
    return [finding(file, 1, "manifest", "package.json is not an object")];
  const out = [];
  const section = (name) => {
    const value = manifest[name];
    return typeof value === "object" && value !== null ? Object.entries(value) : [];
  };
  for (const name of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [dep] of section(name)) {
      if (!RUNTIME_ALLOW_LIST.includes(dep)) {
        out.push(
          finding(
            file,
            lineOf(text, `"${dep}"`),
            "runtime-allow-list",
            `${dep} (${name}) is not an approved runtime dependency (${RUNTIME_ALLOW_LIST.join(", ")})`,
          ),
        );
      }
    }
  }
  for (const name of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "overrides",
    "resolutions",
  ]) {
    for (const [dep, spec] of section(name)) {
      if (typeof spec !== "string" || /[:/]/.test(spec)) {
        out.push(
          finding(
            file,
            lineOf(text, `"${dep}"`),
            "registry-only",
            `${dep} (${name}) must be a plain registry version range, not a git, URL, file or alias source`,
          ),
        );
      }
    }
  }
  for (const name of ["bundleDependencies", "bundledDependencies"]) {
    if (name in manifest)
      out.push(finding(file, lineOf(text, `"${name}"`), "registry-only", `${name} is not allowed`));
  }
  if ("pnpm" in manifest) {
    out.push(
      finding(
        file,
        lineOf(text, '"pnpm"'),
        "pnpm-settings",
        "pnpm settings belong in pnpm-workspace.yaml, not in a package.json `pnpm` field",
      ),
    );
  }
  const manager = manifest["packageManager"];
  if (
    typeof manager !== "string" ||
    !/^pnpm@\d+\.\d+\.\d+(?:\+sha\d+\.[0-9a-f]+)?$/.test(manager)
  ) {
    out.push(
      finding(
        file,
        lineOf(text, '"packageManager"'),
        "package-manager",
        "`packageManager` must pin an exact pnpm version",
      ),
    );
  }
  return out;
}

/** Checks pnpm-lock.yaml: every package resolves from the registry with an integrity hash. */
export function checkLockfile(file, text) {
  const out = [];
  splitLines(text).forEach((raw, index) => {
    if (/^\s*resolution:/.test(raw) && !/integrity:\s*sha\d+-/.test(raw)) {
      out.push(
        finding(file, index + 1, "lockfile-source", "resolution has no registry integrity hash"),
      );
    } else if (EXOTIC_SOURCE.test(raw)) {
      out.push(
        finding(
          file,
          index + 1,
          "lockfile-source",
          "dependency resolves from a git, URL or file source; registry only",
        ),
      );
    }
  });
  return out;
}

/**
 * Checks pnpm-workspace.yaml: the cooldown, strict build-script handling,
 * exotic-source blocking and trust policy are set and not loosened.
 */
export function checkPnpmSettings(file, text) {
  const out = [];
  const sections = topLevelSections(yamlLines(text));
  const scalar = (key) => unquote(sections.get(key)?.value ?? "");
  const lineFor = (key) => sections.get(key)?.line ?? 1;

  if (!(Number(scalar("minimumReleaseAge")) >= MIN_RELEASE_AGE_MINUTES)) {
    out.push(
      finding(
        file,
        lineFor("minimumReleaseAge"),
        "pnpm-settings",
        `minimumReleaseAge must be at least ${MIN_RELEASE_AGE_MINUTES} minutes`,
      ),
    );
  }
  for (const [key, wanted] of [
    ["strictDepBuilds", "true"],
    ["blockExoticSubdeps", "true"],
    ["trustPolicy", "no-downgrade"],
  ]) {
    if (scalar(key) !== wanted)
      out.push(finding(file, lineFor(key), "pnpm-settings", `${key} must be ${wanted}`));
  }
  for (const key of [
    "dangerouslyAllowAllBuilds",
    "neverBuiltDependencies",
    "onlyBuiltDependenciesFile",
    "trustPolicyExclude",
    "trustPolicyIgnoreAfter",
  ]) {
    if (sections.has(key))
      out.push(finding(file, lineFor(key), "pnpm-settings", `${key} must not be set`));
  }
  for (const child of sections.get("allowBuilds")?.children ?? []) {
    const match = /^\s*["']?([^"':]+)["']?\s*:\s*true\b/.exec(child.code);
    if (match && !BUILD_SCRIPT_ALLOW_LIST.includes(match[1])) {
      out.push(
        finding(
          file,
          child.n,
          "build-scripts",
          `${match[1]} is not approved to run install scripts`,
        ),
      );
    }
  }
  for (const child of sections.get("onlyBuiltDependencies")?.children ?? []) {
    const name = unquote(child.code.replace(/^\s*-\s*/, ""));
    if (!BUILD_SCRIPT_ALLOW_LIST.includes(name)) {
      out.push(
        finding(file, child.n, "build-scripts", `${name} is not approved to run install scripts`),
      );
    }
  }
  for (const child of sections.get("minimumReleaseAgeExclude")?.children ?? []) {
    const entry = unquote(child.code.replace(/^\s*-\s*/, ""));
    if (!PINNED_PACKAGE.test(entry)) {
      out.push(
        finding(
          file,
          child.n,
          "pnpm-settings",
          `cooldown exemption ${entry} must name one exact version (name@1.2.3)`,
        ),
      );
    }
  }
  return out;
}

/** Checks .npmrc: the registry is not redirected. */
export function checkNpmrc(file, text) {
  return splitLines(text).flatMap((raw, index) => {
    const match = /^\s*(?:@[\w.-]+:)?registry\s*=\s*(\S+)/.exec(raw);
    return match && match[1] !== "https://registry.npmjs.org/"
      ? [finding(file, index + 1, "registry-only", "the registry must not be redirected")]
      : [];
  });
}
