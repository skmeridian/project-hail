// Checks for tools that are fetched and run without an exact version. Pure: no IO.
import { PINNED_PACKAGE, finding, splitLines } from "./shared.mjs";

/** The parts of a Markdown document that are code: fenced blocks and inline code spans. */
function markdownCode(text) {
  const out = [];
  let fence = "";
  splitLines(text).forEach((raw, index) => {
    const marker = /^\s*(```+|~~~+)/.exec(raw)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? "" : marker.slice(0, 3);
    } else if (fence) {
      out.push({ n: index + 1, text: raw });
    } else {
      for (const span of raw.matchAll(/`([^`]+)`/g))
        out.push({ n: index + 1, text: span[1] ?? "" });
    }
  });
  return out;
}

const FETCH_AND_RUN = [
  /\b(?:curl|wget)\b[^|\n]*\S[^|\n]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|node|python3?|perl|ruby|pwsh|powershell)\b/,
  /\b(?:sh|bash|zsh)\s+(?:-c\s+)?["']?(?:<\(|\$\()\s*(?:curl|wget)\b/,
  /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|\n]*\|\s*(?:iex|Invoke-Expression)\b/i,
];
const PACKAGE_RUNNER =
  /(?:^|[^\w.-])(npx|pnpx|bunx|(?:pnpm|yarn)\s+dlx|npm\s+(?:exec|x))\s+([^`\n]*)/g;

/** The package a download-and-run command would fetch, or "" when it names none or cannot download. */
function fetchedPackage(args) {
  const tokens = args.split(/\s+/).map((token) => token.replace(/^["'(]+|["'),.;:]+$/g, ""));
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "" || /^(?:&&|\|\|?|;|--)$/.test(token)) return "";
    if (token === "--no-install" || token === "--no") return "";
    if (token === "-p" || token === "--package") return tokens[i + 1] ?? "";
    if (token.startsWith("--package=")) return token.slice("--package=".length);
    if (!token.startsWith("-")) return token;
  }
  return "";
}

/**
 * Checks scripts, CI and documentation for tools fetched and run without an
 * exact version: package runners and remote scripts
 * piped into an interpreter. Markdown is checked only inside code.
 */
export function checkCommands(file, text) {
  const out = [];
  const lines = /\.(?:md|markdown)$/i.test(file)
    ? markdownCode(text)
    : splitLines(text).map((raw, index) => ({ n: index + 1, text: raw }));
  for (const line of lines) {
    if (FETCH_AND_RUN.some((pattern) => pattern.test(line.text))) {
      out.push(
        finding(
          file,
          line.n,
          "unpinned-tool",
          "a remote script is piped into an interpreter; download a pinned, verified release instead",
        ),
      );
    }
    for (const match of line.text.matchAll(PACKAGE_RUNNER)) {
      const fetched = fetchedPackage(match[2] ?? "");
      if (fetched !== "" && !PINNED_PACKAGE.test(fetched)) {
        out.push(
          finding(
            file,
            line.n,
            "unpinned-tool",
            `${(match[1] ?? "").replace(/\s+/, " ")} ${fetched} runs an unpinned package; add it as a reviewed devDependency or pin name@1.2.3`,
          ),
        );
      }
    }
  }
  return out;
}
