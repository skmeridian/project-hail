/**
 * The GitHub adapter. Composition code imports from here; everything else
 * uses the forge-neutral `CodeHost` interface.
 */
export { createGitHubCodeHost, githubCapabilities } from "./host.js";
export type { GitHubCodeHost, GitHubCodeHostOptions } from "./host.js";
export { createGitHubWebhookSource } from "./webhook.js";
export type { GitHubWebhookOptions } from "./webhook.js";
export { GITHUB_WEBHOOK_EVENTS } from "./events.js";
export { signGitHubBody, verifyGitHubSignature } from "./signature.js";
export { DEFAULT_API_URL, DEFAULT_API_VERSION, GitHubApi, repoPath } from "./api.js";
export { isFineGrainedToken, readTokenReach } from "./readTokenReach.js";
export type { TokenReach } from "./readTokenReach.js";
export type { GitHubApiOptions } from "./api.js";
export { UNPACED, createWritePacer } from "./pacing.js";
export type { WritePacer, WritePacerOptions } from "./pacing.js";
export { createGhCliTokenSource, withGhCliOperator } from "./ghCli.js";
export type { CommandRunner, GhCliTokenOptions } from "./ghCli.js";
export { ProtectedBranchRefused, canonicalLogin } from "./types.js";
export type { GitHubCheckRun, GitHubEventPayload } from "./types.js";
export type { GitHubMergeability, GitHubPullRequest, MergeBlockedReason } from "./types.js";
export type { GitHubMergeResult } from "./pullWrites.js";
