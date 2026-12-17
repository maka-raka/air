import { request, type IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import { StatusCodes } from "http-status-codes";
import {
  AgentCommandProtocol,
  commandReply,
  type AgentCommandReply,
} from "./agent-command-protocol.js";

/** One bounded request. Errors are deliberately opaque and never retried. */
export class AgentCommandSocketClient {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 180_000,
  ) {
    if (!isAbsolute(socketPath))
      throw new Error("Agent command socket must be absolute");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new Error("Invalid agent command timeout");
  }

  async execute(argv: readonly string[]): Promise<AgentCommandReply> {
    const body = Buffer.from(JSON.stringify(argv));
    if (body.length > AgentCommandProtocol.MaxRequestBytes)
      throw new Error("Agent command is too large");
    try {
      return await this.send(body);
    } catch {
      throw new Error(
        "Agent command refused or outcome uncertain; reconcile before retrying",
      );
    }
  }

  private send(body: Buffer): Promise<AgentCommandReply> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.socketPath,
          method: AgentCommandProtocol.Method,
          path: AgentCommandProtocol.Path,
          agent: false,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            "Content-Type": AgentCommandProtocol.MediaType,
            "Content-Length": body.length,
          },
        },
        (response) => {
          void this.read(response).then(resolve, reject);
        },
      );
      outgoing.once("error", reject);
      outgoing.end(body);
    });
  }

  private async read(response: IncomingMessage): Promise<AgentCommandReply> {
    if (response.statusCode !== StatusCodes.OK) {
      response.destroy();
      throw new Error("Agent command unavailable");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > AgentCommandProtocol.MaxReplyBytes)
        throw new Error("Agent command response is too large");
      chunks.push(bytes);
    }
    if (!response.complete) throw new Error("Incomplete agent command reply");
    const reply = commandReply(JSON.parse(Buffer.concat(chunks).toString()));
    if (!reply) throw new Error("Invalid agent command reply");
    return reply;
  }
}
