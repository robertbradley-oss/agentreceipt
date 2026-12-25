/** Keep observation, direct capsules and stdin batches on the same bounded path grammar. */
const SAFE_PATH = /^(?!-)(?!(?:\.git|\.agentreceipt|\.agents|\.codex-scope)(?:\/|$))(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/i;

export function validProtectedFiles(paths: readonly string[]): boolean {
  return paths.length >= 1 && paths.length <= 100 && new Set(paths).size === paths.length
    && paths.every((path) => typeof path === "string" && path.length <= 1024 && SAFE_PATH.test(path));
}
