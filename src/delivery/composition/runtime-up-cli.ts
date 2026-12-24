import { DockerRuntimeInventory } from "../adapters/local/docker-runtime-inventory.js";
import { CheckRuntimeStart } from "../application/check-runtime-start.js";
import { ManagedBrokerSession } from "../adapters/local/managed-broker-session.js";
import { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";
import { planRuntimeRelease } from "./runtime-release-cli.js";
import { required } from "./config.js";

const Check = "--check";
const Usage =
  "Usage: air up --check <manifest-file> <approved-commit-sha> <role-env-directory> (start is not implemented)";
const Commit = /^[a-f0-9]{40}$/;

export async function checkRuntimeUp(args: readonly string[]): Promise<string> {
  const [flag, path, commit, directory, ...rest] = args;
  if (flag !== Check || rest.length > 0) throw new Error(Usage);
  if (!path || !commit) throw new Error(Usage);
  if (!directory || !Commit.test(commit)) throw new Error(Usage);
  const roles = new RuntimeRoleEnvironments();
  const host = new ManagedBrokerSession();
  await new CheckRuntimeStart(
    planRuntimeRelease,
    (dir, repository) => roles.read(dir, process.cwd(), repository),
    async (lock, settings) => {
      const options = {
        ...settings,
        path: required(process.env, "PATH"),
        home: required(process.env, "HOME"),
      };
      await host.checkBoth(lock, options);
      await new DockerRuntimeInventory(options).requireEmpty();
    },
  ).run(path, commit, directory);
  return "Runtime preflight passed: release, local role configuration, images, agent egress and empty scoped container inventory. No services started; live repository identity, credentials, host acceptance and service health remain required.";
}
