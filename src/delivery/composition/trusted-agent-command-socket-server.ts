import { chmod, lstat, realpath } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isAbsolute, join } from "node:path";
import { StatusCodes } from "http-status-codes";
import {
  AgentCommandProtocol,
  type AgentCommandReply,
} from "../adapters/local/agent-command-protocol.js";

import {
  BrokerIdentityProtocol,
  type BrokerIdentity,
} from "../adapters/local/broker-identity-protocol.js";

type CommandPort = Readonly<{
  execute(value: unknown): Promise<AgentCommandReply | null>;
}>;

const PrivateDirectory = 0o700;
const PrivateSocket = 0o600;
const PermissionMask = 0o777;
const PositiveDecimal = /^[1-9][0-9]*$/;

/** Private, single-issue transport. One command in flight; no TCP listener. */
export class TrustedAgentCommandSocketServer {
  readonly socketPath: string;
  private server: Server | null = null;
  private busy = false;
  private readonly active = new Set<Promise<void>>();

  constructor(
    private readonly directory: string,
    private readonly commands: CommandPort,
    private readonly identity?: BrokerIdentity,
  ) {
    if (!isAbsolute(directory))
      throw new Error("Agent command socket directory must be absolute");
    this.socketPath = join(directory, "commands.sock");
  }

  async start(): Promise<void> {
    await this.verifyDirectory();
    if (this.server) throw new Error("Agent command listener already started");
    const server = createServer({
      maxHeaderSize: 4096,
      headersTimeout: 5000,
      requestTimeout: 10000,
      connectionsCheckingInterval: 1000,
    });
    server.maxConnections = 8;
    server.maxRequestsPerSocket = 1;
    server.on("request", (request, response) => {
      const task = this.handle(request, response);
      this.active.add(task);
      void task.finally(() => this.active.delete(task));
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.socketPath, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      await chmod(this.socketPath, PrivateSocket);
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.server = null;
      throw error;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    await Promise.allSettled([...this.active]);
    this.server = null;
  }

  private async verifyDirectory(): Promise<void> {
    if ((await realpath(this.directory)) !== this.directory)
      throw new Error("Agent command socket directory must be canonical");
    const info = await lstat(this.directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Agent command socket directory must be owned");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Agent command socket directory must be private");
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.method === BrokerIdentityProtocol.Method &&
      request.url === BrokerIdentityProtocol.Path
    ) {
      return this.identityReply(response);
    }
    if (request.method !== AgentCommandProtocol.Method)
      return this.reply(response, StatusCodes.METHOD_NOT_ALLOWED);
    if (request.url !== AgentCommandProtocol.Path)
      return this.reply(response, StatusCodes.NOT_FOUND);
    if (request.headersDistinct["transfer-encoding"])
      return this.reply(response, StatusCodes.BAD_REQUEST);
    if (this.header(request, "content-type") !== AgentCommandProtocol.MediaType)
      return this.reply(response, StatusCodes.UNSUPPORTED_MEDIA_TYPE);
    const length = this.header(request, "content-length");
    if (!length || !PositiveDecimal.test(length))
      return this.reply(response, StatusCodes.BAD_REQUEST);
    const size = Number(length);
    if (size > AgentCommandProtocol.MaxRequestBytes)
      return this.reply(response, StatusCodes.REQUEST_TOO_LONG);
    if (this.busy) return this.reply(response, StatusCodes.TOO_MANY_REQUESTS);
    this.busy = true;
    try {
      const argv = await this.read(request, size);
      if (argv === null) return this.reply(response, StatusCodes.BAD_REQUEST);
      const result = await this.commands.execute(argv);
      if (!result) return this.reply(response, StatusCodes.FORBIDDEN);
      const body = Buffer.from(JSON.stringify(result));
      if (body.length > AgentCommandProtocol.MaxReplyBytes)
        return this.reply(response, StatusCodes.SERVICE_UNAVAILABLE);
      this.reply(response, StatusCodes.OK, body);
    } catch {
      this.reply(response, StatusCodes.SERVICE_UNAVAILABLE);
    } finally {
      this.busy = false;
    }
  }

  private identityReply(response: ServerResponse): void {
    if (!this.identity) return this.reply(response, StatusCodes.NOT_FOUND);
    this.reply(
      response,
      StatusCodes.OK,
      Buffer.from(JSON.stringify(this.identity)),
    );
  }

  private async read(
    request: IncomingMessage,
    expected: number,
  ): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > expected) return null;
      chunks.push(bytes);
    }
    if (size !== expected || !request.complete) return null;
    try {
      return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
    } catch {
      return null;
    }
  }

  private header(request: IncomingMessage, name: string): string | undefined {
    const values = request.headersDistinct[name];
    return values?.length === 1 ? values[0] : undefined;
  }

  private reply(
    response: ServerResponse,
    status: number,
    body: Buffer = Buffer.alloc(0),
  ): void {
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, {
      "Content-Type": AgentCommandProtocol.MediaType,
      "Content-Length": body.length,
      Connection: "close",
    });
    response.end(body);
  }
}
