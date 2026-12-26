/** Whether untrusted text is a plain path inside a repository. Anything else is never looked up. */
export function isRepoPath(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (text === "" || /[\u0000-\u001f\u007f\\:]/u.test(text)) return false;
  return text.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
