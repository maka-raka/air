import { isAbsolute, resolve } from "node:path";
import {
  DefaultBranchAdmission,
  DefaultBranchIntegrity,
} from "../application/default-branch-integrity.js";
import type { AuditPort } from "../application/audit.js";
import { GitHubDefaultBranchHistory } from "../adapters/github/default-branch-history.js";
import type { GitHubRestClient } from "../adapters/github/github-rest-client.js";
import { SignedBranchCheckpoint } from "../adapters/local/signed-branch-checkpoint.js";
import type { Ed25519RecordSigner } from "../adapters/signature/record-signature.js";
import { Ed25519RecordVerifier } from "../adapters/signature/record-signature.js";
import { DeliveryMode } from "../domain/delivery-mode.js";

export type IntegrityConfig = Readonly<{ file: string; baseline: string }>;
type Env = Readonly<Record<string, string | undefined>>;

export function readIntegrityConfig(
  env: Env,
  mode: DeliveryMode,
): IntegrityConfig | undefined {
  const configured = Boolean(
    env.AIR_LITE_TRUSTED_HEAD || env.AIR_LITE_INTEGRITY_FILE,
  );
  if (mode !== DeliveryMode.Lite && configured)
    throw new Error("Set AIR_MODE=lite when configuring branch integrity");
  if (mode !== DeliveryMode.Lite) return undefined;
  const baseline = env.AIR_LITE_TRUSTED_HEAD ?? "";
  const file = env.AIR_LITE_INTEGRITY_FILE ?? "";
  if (!/^[a-f0-9]{40}$/.test(baseline))
    throw new Error("Set AIR_LITE_TRUSTED_HEAD to the reviewed main SHA");
  if (!isAbsolute(file) || resolve(file) !== file)
    throw new Error("Set absolute AIR_LITE_INTEGRITY_FILE");
  return { file, baseline };
}

export function composeIntegrityMonitor(
  config: IntegrityConfig,
  client: GitHubRestClient,
  repositoryId: number,
  approvers: readonly number[],
  signer: Ed25519RecordSigner,
  audit: AuditPort,
) {
  return new DefaultBranchIntegrity(
    new GitHubDefaultBranchHistory(client, repositoryId),
    new SignedBranchCheckpoint({
      ...config,
      repositoryId,
      verifier: signer.verifier,
      signer,
    }),
    config.baseline,
    approvers,
    audit,
  );
}

export function composeIntegrityAdmission(
  config: IntegrityConfig,
  client: GitHubRestClient,
  repositoryId: number,
  publicKey: string,
) {
  return new DefaultBranchAdmission(
    new GitHubDefaultBranchHistory(client, repositoryId),
    new SignedBranchCheckpoint({
      ...config,
      repositoryId,
      verifier: Ed25519RecordVerifier.fromBase64(
        publicKey,
        "AIR_OPERATOR_PUBLIC_KEY",
      ),
    }),
  );
}
