import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export async function git(root, args) {
  return (await execFileAsync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" })).stdout.trim();
}
export function outputPath(output, label) {
  const line = output.split("\n").find((line) => line.startsWith(`${label}: `));
  if (!line) throw new Error(`Missing ${label}`);
  return line.slice(label.length + 2);
}
export async function createFixture({ objectFormat } = {}) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "agentreceipt-protected-"));
  const cleanup = async () => {
    const resolved = await realpath(root);
    if (dirname(resolved) !== parent || !basename(resolved).startsWith("agentreceipt-protected-")) {
      throw new Error("Fixture cleanup boundary mismatch");
    }
    await rm(resolved, { recursive: true, force: true });
  };
  try {
    await git(root, ["init", ...(objectFormat ? [`--object-format=${objectFormat}`] : [])]);
    await git(root, ["config", "user.name", "AgentReceipt Fixture"]);
    await git(root, ["config", "user.email", "fixture@example.invalid"]);
    await git(root, ["remote", "add", "origin", "https://github.com/example/protected-files.git"]);
    await writeFile(join(root, ".gitignore"), ".agentreceipt/\n");
    await writeFile(join(root, "contract.txt"), "PRIVATE_CONTENT_CANARY_contract_v1\n");
    await writeFile(join(root, "policy.txt"), "PRIVATE_CONTENT_CANARY_policy_v1\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "protected baseline"]);
    return { root, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
