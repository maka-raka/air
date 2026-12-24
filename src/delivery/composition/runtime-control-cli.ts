import { realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { RuntimeAction } from "../application/runtime-control.js";
import { FileRuntimeOwnership } from "../adapters/local/file-runtime-ownership.js";
import { RuntimeControlChannel } from "../adapters/local/runtime-control-channel.js";

export async function runtimeControlCommand(
  action: RuntimeAction,
  args: readonly string[],
): Promise<string> {
  const [raw, ...rest] = args;
  const usage = "Usage: air " + action + " <repository-id>";
  if (!raw || rest.length !== 0) throw new Error(usage);
  const repositoryId = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(repositoryId))
    throw new Error(usage);
  const home = await realpath(userInfo().homedir);
  const checkout = await realpath(process.cwd());
  const ownership = new FileRuntimeOwnership(home, repositoryId);
  if (!(await ownership.hasOwnership())) return absent(action);
  const text = await new RuntimeControlChannel(
    ownership.controlPath(),
    repositoryId,
    checkout,
  ).execute(action);
  if (action === RuntimeAction.Status)
    return text + "\nTracked startup readiness, not continuous health.";
  return text;
}

function absent(action: RuntimeAction): string {
  if (action !== RuntimeAction.Status)
    throw new Error("No managed ownership found; no action taken.");
  return "No managed ownership found. Container state has not been checked.";
}
