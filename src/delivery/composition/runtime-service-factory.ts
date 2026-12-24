import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  RuntimeRole,
  type RuntimeService,
} from "../application/supervise-runtime.js";
import { RuntimeServiceProcess } from "../adapters/local/runtime-service-process.js";
import { SupervisedFlag } from "./runtime-worker-channel.js";
import type { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";

type Snapshot = Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;
type ProcessOptions = ConstructorParameters<typeof RuntimeServiceProcess>[0];
type Launch = (options: ProcessOptions) => RuntimeService;
const Entry = {
  [RuntimeRole.Push]: "trusted-broker-cli.js",
  [RuntimeRole.Command]: "trusted-command-broker-service-cli.js",
  [RuntimeRole.Ui]: "console.js",
  [RuntimeRole.Queue]: "trusted-broker-queue-cli.js",
  [RuntimeRole.Poller]: "local.js",
} as const;

/** Binds trusted installed entrypoints to the exact validated role snapshot.
 * No arbitrary command, env file loading, or inherited environment. */
export class RuntimeServiceFactory {
  constructor(
    private readonly snapshot: Snapshot,
    private readonly checkout: string,
    private readonly manifest: string,
    private readonly commit: string,
    private readonly host: Readonly<{ path: string; home: string }>,
    private readonly launch: Launch = (options) =>
      new RuntimeServiceProcess(options),
  ) {}

  start(role: RuntimeRole): RuntimeService {
    const args =
      role === RuntimeRole.Queue
        ? [
            SupervisedFlag,
            "--managed",
            resolve(this.checkout, this.manifest),
            this.commit,
          ]
        : [SupervisedFlag];
    return this.launch({
      entry: fileURLToPath(new URL(Entry[role], import.meta.url)),
      args,
      cwd: this.checkout,
      env: {
        ...this.snapshot.environment(role),
        AIR_MANAGED_REPOSITORY_ID: String(this.snapshot.settings.repositoryId),
        PATH: this.host.path,
        HOME: this.host.home,
      },
    });
  }
}
