import {
  isSecretName,
  parseSecretDeclarations,
  referencedNames,
  SecretError,
} from "../../secrets/index.js";
import type { SecretDeclaration } from "../../secrets/index.js";
import type { IssueList } from "../issues.js";
import { isPlainObject } from "../merge.js";

/** The key of the `secrets:` section that holds provider options instead of a declaration. */
const PROVIDERS = "providers";

/**
 * The declared secrets of a `secrets:` section, validated by the secrets
 * module, which owns the rules for names and sources. The reserved
 * `providers` key is not a declaration and is left out.
 *
 * @throws {SecretError} `invalid`, naming every bad declaration and never a value.
 */
export function secretDeclarations(section: unknown): SecretDeclaration[] {
  if (!isPlainObject(section)) return parseSecretDeclarations(section);
  return parseSecretDeclarations(
    Object.fromEntries(Object.entries(section).filter(([key]) => key !== PROVIDERS)),
  );
}

/** Turns the secrets module's `secrets.<name>: <problem>; ...` text into one issue per problem. */
function recordDeclarationProblems(error: SecretError, issues: IssueList): void {
  for (const problem of error.message.split("; ")) {
    const match = /^secrets(?:\.([^:]+))?: (.*)$/su.exec(problem);
    const name = match?.[1];
    issues.add(name === undefined ? ["secrets"] : ["secrets", name], match?.[2] ?? problem);
  }
}

function checkReferences(
  value: unknown,
  path: PropertyKey[],
  declared: ReadonlySet<string>,
  issues: IssueList,
): void {
  if (typeof value === "string") {
    for (const name of referencedNames(value)) {
      // The name is not echoed: something pasted between the braces by mistake must not travel on.
      if (!isSecretName(name))
        issues.add(path, "has a ${secret:NAME} reference with a malformed name");
      else if (!declared.has(name))
        issues.add(path, "refers to a secret that is not declared under secrets");
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      checkReferences(item, [...path, index], declared, issues);
    });
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      checkReferences(item, [...path, key], declared, issues);
    }
  }
}

/**
 * The one-place rule for secrets: every declaration is valid, and every
 * `${secret:NAME}` anywhere in the document names a declared secret. Pure;
 * it only records problems, and no problem repeats a value.
 */
export function checkSecrets(raw: Readonly<Record<string, unknown>>, issues: IssueList): void {
  let declared: readonly SecretDeclaration[];
  try {
    declared = secretDeclarations(raw["secrets"]);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    recordDeclarationProblems(error, issues);
    return;
  }
  const names = new Set(declared.map((declaration) => declaration.name));
  const section = isPlainObject(raw["secrets"]) ? raw["secrets"] : {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "secrets") checkReferences(value, [key], names, issues);
  }
  checkReferences(section[PROVIDERS], ["secrets", PROVIDERS], names, issues);
}
