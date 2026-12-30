import { request } from "node:http";
import { isAbsolute } from "node:path";
import { StatusCodes } from "http-status-codes";
import type { PushRequest } from "../github/trusted-push-broker.js";
import { PushBundleProtocol } from "./push-bundle-protocol.js";

export const AgentPushResult = {
  Published: "published",
  /** The broker validated the commit and keeps it for operator approval. */
  Held: "held",
  Rejected: "rejected",
  Busy: "busy",
  Uncertain: "uncertain",
} as const;
export type AgentPushResult =
  (typeof AgentPushResult)[keyof typeof AgentPushResult];

export interface PushBundlePublisher {
  publish(proposal: PushRequest, bundle: Buffer): Promise<AgentPushResult>;
}

const Rejections: ReadonlySet<number> = new Set([
  StatusCodes.BAD_REQUEST,
  StatusCodes.FORBIDDEN,
  StatusCodes.NOT_FOUND,
  StatusCodes.METHOD_NOT_ALLOWED,
  StatusCodes.REQUEST_TOO_LONG,
  StatusCodes.UNSUPPORTED_MEDIA_TYPE,
]);

/** One bounded local socket request. Never retries or falls back to Git. */
export class AgentPushSocketClient implements PushBundlePublisher {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 180_000,
  ) {
    if (!isAbsolute(socketPath))
      throw new Error("Broker socket must be absolute");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new Error("Invalid broker timeout");
  }

  async publish(
    proposal: PushRequest,
    bundle: Buffer,
  ): Promise<AgentPushResult> {
    if (bundle.length <= 0 || bundle.length > PushBundleProtocol.MaxBundleBytes)
      return AgentPushResult.Rejected;
    const metadata = JSON.stringify({
      repositoryId: proposal.repositoryId,
      issue: proposal.issue,
      ref: proposal.ref,
      expectedHead: proposal.expectedHead,
      newHead: proposal.newHead,
    });
    if (Buffer.byteLength(metadata) > PushBundleProtocol.MaxMetadataBytes)
      return AgentPushResult.Rejected;
    try {
      const code = await this.send(metadata, bundle);
      if (code === StatusCodes.NO_CONTENT) return AgentPushResult.Published;
      if (code === StatusCodes.ACCEPTED) return AgentPushResult.Held;
      if (code === StatusCodes.TOO_MANY_REQUESTS) return AgentPushResult.Busy;
      if (Rejections.has(code)) return AgentPushResult.Rejected;
      return AgentPushResult.Uncertain;
    } catch {
      // A disconnect after dispatch can mean publication already happened.
      // No automatic retry, no direct push and no server response text.
      return AgentPushResult.Uncertain;
    }
  }

  private send(metadata: string, bundle: Buffer): Promise<number> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.socketPath,
          method: PushBundleProtocol.Method,
          path: PushBundleProtocol.Path,
          agent: false,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            [PushBundleProtocol.MetadataHeader]: metadata,
            "Content-Type": PushBundleProtocol.MediaType,
            "Content-Length": bundle.length,
          },
        },
        (response) => {
          response.once("error", reject);
          response.once("end", () => {
            if (!response.complete)
              reject(new Error("Incomplete broker reply"));
            else resolve(response.statusCode ?? 0);
          });
          response.resume();
        },
      );
      outgoing.once("error", reject);
      outgoing.end(bundle);
    });
  }
}
