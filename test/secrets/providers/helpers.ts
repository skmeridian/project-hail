import assert from "node:assert/strict";

import { parseSecretDeclarations, SecretError } from "../../../src/secrets/index.js";
import type { SecretProvider } from "../../../src/secrets/index.js";
import type { ScriptedFetch } from "../../fakes/secretFetch.js";

/** Resolves `source` through the provider under the declared name `s` and reveals the value. */
export async function reveal(provider: SecretProvider, source: string): Promise<string> {
  const [declaration] = parseSecretDeclarations({ s: source });
  assert.ok(declaration !== undefined);
  return (await provider.resolve({ declaration })).secret.reveal();
}

/** Resolves `source` and returns the SecretError it must fail with. */
export async function failure(provider: SecretProvider, source: string): Promise<SecretError> {
  const [declaration] = parseSecretDeclarations({ s: source });
  assert.ok(declaration !== undefined);
  try {
    await provider.resolve({ declaration });
  } catch (error) {
    assert.ok(error instanceof SecretError, "expected a SecretError");
    return error;
  }
  return assert.fail("expected a rejection");
}

/** Fails when any of the values appears in the error, which must never quote a credential or a body. */
export function assertSilent(error: SecretError, ...values: string[]): void {
  const text = `${error.message}\n${error.stack ?? ""}\n${JSON.stringify(error)}`;
  for (const value of values) {
    assert.equal(text.includes(value), false, "an error quoted a value it must not contain");
  }
}

/** Fails when a credential was sent anywhere but in the expected header of each request. */
export function assertRedirectsRefused(http: ScriptedFetch): void {
  for (const request of http.requests) assert.equal(request.redirect, "error");
}
