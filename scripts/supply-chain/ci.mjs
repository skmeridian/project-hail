// Checks for GitHub Actions workflows and container images. Pure: no IO.
import {
  ACTION_ALLOW_LIST,
  DIGEST,
  PINNED_ACTION,
  finding,
  splitLines,
  topLevelSections,
  unquote,
  yamlLines,
} from "./shared.mjs";

const grantsWrite = (value, children) =>
  /^write-all\b/.test(value) ||
  /:\s*write\b/.test(value) ||
  children.some((child) => /:\s*write\b/.test(child.code));

function imageFinding(file, line) {
  const match = /^\s*(?:-\s+)?image:\s*(\S.*)$/.exec(line.code);
  if (!match || DIGEST.test(unquote(match[1] ?? ""))) return [];
  return [
    finding(
      file,
      line.n,
      "image-digest",
      `image ${unquote(match[1] ?? "")} is not pinned by digest (name:tag@sha256:...)`,
    ),
  ];
}

/** Whether an action, named as in `uses:`, is on the allow-list. An action in a subdirectory counts as its repository. */
function isAllowedAction(target) {
  const [owner = "", name = ""] = target.replace(/@.*$/, "").split("/");
  return ACTION_ALLOW_LIST.some((one) => one === `${owner}/*` || one === `${owner}/${name}`);
}

/** What is wrong with the action a line uses. One of this repository (`./`) is checked in its own file. */
function usesFindings(file, line) {
  // Also with the key in quotes, inside braces, or with its value on the next line, which is refused.
  const uses = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:(?:\s+([^\s,}]*)|$)/.exec(line.code);
  const target = unquote(uses?.[1] ?? "");
  if (!uses || target.startsWith("./")) return [];
  const out = [];
  const report = (rule, message) =>
    out.push(finding(file, line.n, rule, `${target || "an action"} ${message}`));
  if (target.startsWith("docker://")) {
    if (!DIGEST.test(target)) report("action-pin", "is not pinned by digest");
  } else if (!PINNED_ACTION.test(target)) {
    report("action-pin", "is not pinned to a full 40-character commit SHA");
  } else if (!/#\s*v?\d/.test(line.raw.slice(line.code.length))) {
    report(
      "action-version-comment",
      "needs a trailing comment naming the version (for example `# v1.2.3`)",
    );
  }
  if (!isAllowedAction(target)) {
    report(
      "action-allow-list",
      `is not on the list of allowed actions (${ACTION_ALLOW_LIST.join(", ")})`,
    );
  }
  return out;
}

/** Checks the file of an action in this repository: the actions it uses follow the rules of a workflow. */
export function checkAction(file, text) {
  return yamlLines(text).flatMap((line) => usesFindings(file, line));
}

/**
 * Checks one GitHub Actions workflow: only allowed actions, pinned to a commit SHA with a
 * version comment, read-only top-level permissions, explicit per-job
 * permissions, no `pull_request_target`, no secrets in pull-request-triggered
 * workflows, images by digest, and frozen-lockfile installs.
 */
export function checkWorkflow(file, text) {
  const out = [];
  const lines = yamlLines(text);
  const sections = topLevelSections(lines);

  const permissions = sections.get("permissions");
  if (!permissions) {
    out.push(finding(file, 1, "workflow-permissions", "workflow has no top-level `permissions`"));
  } else if (grantsWrite(permissions.value, permissions.children)) {
    out.push(
      finding(
        file,
        permissions.line,
        "workflow-permissions",
        "top-level `permissions` must be read-only; grant write scopes on the one job that needs them",
      ),
    );
  }

  const jobLines = sections.get("jobs")?.children ?? [];
  const jobIndent = jobLines[0]?.indent ?? -1;
  jobLines.forEach((line, index) => {
    if (line.indent !== jobIndent) return;
    const rest = jobLines.slice(index + 1);
    const end = rest.findIndex((next) => next.indent <= jobIndent);
    const body = end === -1 ? rest : rest.slice(0, end);
    const keyIndent = body[0]?.indent ?? -1;
    const own = body.find(
      (next) => next.indent === keyIndent && /^\s*permissions\s*:/.test(next.code),
    );
    if (!own) {
      out.push(
        finding(
          file,
          line.n,
          "job-permissions",
          `job ${line.code.trim().replace(/:.*$/, "")} has no \`permissions\` of its own`,
        ),
      );
    } else if (/:\s*write-all\b/.test(own.code)) {
      out.push(
        finding(
          file,
          own.n,
          "job-permissions",
          "`write-all` is not least privilege; name the scopes",
        ),
      );
    }
  });

  const on = sections.get("on");
  const triggers = on ? [on.value, ...on.children.map((child) => child.code)].join("\n") : "";
  const prTriggered = /\bpull_request\b/.test(triggers);

  for (const line of lines) {
    out.push(...usesFindings(file, line));
    out.push(...imageFinding(file, line));
    if (/\bpull_request_target\b/.test(line.code)) {
      out.push(
        finding(file, line.n, "pull-request-target", "`pull_request_target` is not allowed"),
      );
    }
    if (/\bpnpm\s+(?:install|i)\b/.test(line.code) && !line.code.includes("--frozen-lockfile")) {
      out.push(
        finding(
          file,
          line.n,
          "frozen-lockfile",
          "`pnpm install` in CI must use `--frozen-lockfile`",
        ),
      );
    }
    if (prTriggered) {
      const named = [...line.code.matchAll(/\bsecrets\.(\w+)/g)].filter(
        (match) => match[1] !== "GITHUB_TOKEN",
      );
      if (named.length > 0 || /^\s*secrets:\s*inherit\b/.test(line.code)) {
        out.push(
          finding(
            file,
            line.n,
            "pr-secrets",
            "a pull-request-triggered workflow must not read repository secrets",
          ),
        );
      }
    }
  }
  return out;
}

/**
 * Checks a Compose file: every pulled `image:` is pinned by digest. An image
 * beside a `build:` key in the same mapping is the tag given to a local build,
 * not something pulled, so it is exempt.
 */
export function checkCompose(file, text) {
  const lines = yamlLines(text);
  return lines.flatMap((line, index) => {
    const found = imageFinding(file, line);
    if (found.length === 0) return found;
    const sameMapping = (candidates) => {
      const end = candidates.findIndex((other) => other.indent < line.indent);
      return end === -1 ? candidates : candidates.slice(0, end);
    };
    const siblings = [
      ...sameMapping(lines.slice(0, index).reverse()),
      ...sameMapping(lines.slice(index + 1)),
    ];
    const built = siblings.some(
      (other) => other.indent === line.indent && /^\s*build\s*:/.test(other.code),
    );
    return built ? [] : found;
  });
}

/**
 * Checks a Dockerfile: every external `FROM` (and `COPY --from=`) image is
 * pinned by digest. A `FROM` that names a build argument is judged by the
 * argument's default, so the image built without overrides is the pinned one.
 */
export function checkDockerfile(file, text) {
  const out = [];
  const stages = new Set();
  const defaults = new Map();
  const expand = (value) =>
    value.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced, bare) => {
      return defaults.get(braced ?? bare) ?? whole;
    });
  splitLines(text).forEach((raw, index) => {
    const arg = /^\s*ARG\s+(\w+)=(\S+)/i.exec(raw);
    if (arg) defaults.set(arg[1], unquote(arg[2] ?? ""));
    const from = /^\s*FROM\s+(.*)$/i.exec(raw);
    if (from) {
      const tokens = (from[1] ?? "")
        .split(/\s+/)
        .filter((token) => token !== "" && !token.startsWith("--"));
      const image = expand(tokens[0] ?? "");
      const external = image.toLowerCase() !== "scratch" && !stages.has(image.toLowerCase());
      if (external && !DIGEST.test(image)) {
        out.push(
          finding(
            file,
            index + 1,
            "image-digest",
            `FROM ${image} is not pinned by digest (name:tag@sha256:...)`,
          ),
        );
      }
      if (/^as$/i.test(tokens[1] ?? "") && tokens[2]) stages.add(tokens[2].toLowerCase());
      return;
    }
    const copyFrom = /^\s*COPY\s.*--from=(\S+)/i.exec(raw);
    const source = expand(copyFrom?.[1] ?? "");
    if (
      source &&
      !/^\d+$/.test(source) &&
      !stages.has(source.toLowerCase()) &&
      !DIGEST.test(source)
    ) {
      out.push(
        finding(file, index + 1, "image-digest", `COPY --from=${source} is not pinned by digest`),
      );
    }
  });
  return out;
}
