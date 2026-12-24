/** The public surface of the secrets module. Import from here, not from the files behind it. */
export { Secret, SECRET_PLACEHOLDER } from "./secret.js";
export { SecretError } from "./types.js";
export type {
  ProvidedSecret,
  SecretDeclaration,
  SecretErrorCode,
  SecretProvider,
  SecretRequest,
  SecretStatus,
} from "./types.js";
export { isSecretName, parseSecretDeclarations, parseSource } from "./declarations.js";
export { DEFAULT_SECRET_TTL_MS, SecretResolver } from "./resolver.js";
export type { SecretResolverOptions } from "./resolver.js";
export { MIN_REGISTERED_LENGTH, SecretValueRegistry } from "./registry.js";
export {
  collectConfigStrings,
  collectSecretReferences,
  expandSecretReferences,
  hasSecretReference,
  referencedNames,
  stripSecretReferences,
} from "./references.js";
export type { ConfigString, SecretReference } from "./references.js";
export { auditSecrets, formatSecretsAudit, formatSecretsCheck, secretUsage } from "./audit.js";
export type { SecretsAudit, UndeclaredSecret } from "./audit.js";
export { createEnvProvider, readEnv } from "./providers/env.js";
export type { EnvSource } from "./providers/env.js";
export { createFileProvider, MAX_SECRET_FILE_BYTES, secretFilePath } from "./providers/file.js";
export type { SecretFileReader } from "./providers/file.js";
export {
  createExecProvider,
  DEFAULT_EXEC_TIMEOUT_MS,
  EXEC_BASE_ENV,
  MAX_EXEC_OUTPUT_BYTES,
} from "./providers/exec.js";
export type { SecretExecResult, SecretExecRunner, SecretExecSpec } from "./providers/exec.js";
export { nodeSecretExecRunner, nodeSecretFileReader } from "./node.js";
export {
  cachedTokenSource,
  codeForStatus,
  DEFAULT_SECRET_HTTP_TIMEOUT_MS,
  MAX_SECRET_RESPONSE_CHARS,
  secretTokenSource,
} from "./providers/http.js";
export type {
  CredentialSource,
  IssuedToken,
  SecretFetch,
  SecretLookup,
  TokenCacheOptions,
  TokenSource,
} from "./providers/http.js";
export { createVaultProvider, parseVaultLocator } from "./providers/vault.js";
export type { VaultLocator, VaultProviderOptions } from "./providers/vault.js";
export { awsUriEncode, signAwsRequest } from "./providers/awsSigV4.js";
export type { AwsCredentials, AwsSigningInput } from "./providers/awsSigV4.js";
export {
  awsCredentialsFromSecrets,
  awsErrorType,
  createAwsParameterStoreProvider,
  createAwsSecretsManagerProvider,
} from "./providers/aws.js";
export type { AwsProviderOptions } from "./providers/aws.js";
export {
  AZURE_KEY_VAULT_API_VERSION,
  azureClientCredentialsToken,
  azureManagedIdentityToken,
  createAzureKeyVaultProvider,
} from "./providers/azure.js";
export type {
  AzureClientCredentialsOptions,
  AzureKeyVaultProviderOptions,
  AzureManagedIdentityOptions,
} from "./providers/azure.js";
export {
  crc32c,
  createGoogleSecretManagerProvider,
  googleMetadataToken,
  googleServiceAccountToken,
} from "./providers/google.js";
export type {
  GoogleMetadataTokenOptions,
  GoogleSecretManagerProviderOptions,
  GoogleServiceAccountTokenOptions,
} from "./providers/google.js";
