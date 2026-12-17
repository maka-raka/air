import { get, type IncomingMessage } from "node:http";
import { StatusCodes } from "http-status-codes";
import {
  BrokerIdentityProtocol,
  matchesBrokerIdentity,
  type BrokerIdentity,
} from "./broker-identity-protocol.js";

const TimeoutMs = 5000;

/** A bounded read-only identity check on an already trusted local socket. */
export class BrokerSocketIdentityClient {
  async verify(path: string, expected: BrokerIdentity): Promise<void> {
    try {
      const value = await this.read(path);
      if (!matchesBrokerIdentity(value, expected))
        throw new Error("Broker identity mismatch");
    } catch {
      throw new Error("Broker identity unavailable or mismatched");
    }
  }

  private read(path: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const request = get(
        { socketPath: path, path: BrokerIdentityProtocol.Path },
        (response) => {
          void this.decode(response).then(resolve, reject);
        },
      );
      const timer = setTimeout(
        () => request.destroy(new Error("Broker identity timeout")),
        TimeoutMs,
      );
      request.once("error", reject);
      request.once("close", () => clearTimeout(timer));
    });
  }

  private async decode(response: IncomingMessage): Promise<unknown> {
    if (response.statusCode !== StatusCodes.OK) {
      response.destroy();
      throw new Error("Unexpected broker identity status");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > BrokerIdentityProtocol.MaxBytes) {
        response.destroy();
        throw new Error("Broker identity too large");
      }
      chunks.push(bytes);
    }
    if (!response.complete) throw new Error("Incomplete broker identity");
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  }
}
