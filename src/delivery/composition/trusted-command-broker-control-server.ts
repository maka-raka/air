import { chmod } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { StatusCodes } from "http-status-codes";
import {
  CommandBrokerControl,
  validControlId,
  verifyControlDirectory,
} from "../adapters/local/command-broker-control.js";

type Provisioner = Readonly<{ ensure(issue: number): Promise<string> }>;

/** Management listener; never mount this socket into an agent container. */
export class TrustedCommandBrokerControlServer {
  readonly socketPath: string;
  private server: Server | null = null;
  private active: Promise<void> | null = null;

  constructor(
    private readonly directory: string,
    private readonly repositoryId: number,
    private readonly provisioner: Provisioner,
  ) {
    if (!validControlId(repositoryId)) throw new Error("Invalid repository");
    this.socketPath = join(directory, CommandBrokerControl.Socket);
  }

  async start(): Promise<void> {
    await verifyControlDirectory(this.directory);
    if (this.server) throw new Error("Control listener already started");
    const server = createServer({
      maxHeaderSize: 2048,
      headersTimeout: 5000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    });
    server.maxConnections = 8;
    server.maxRequestsPerSocket = 1;
    server.on("request", (request, response) => {
      if (this.active)
        return this.reply(response, StatusCodes.TOO_MANY_REQUESTS);
      const task = this.handle(request, response);
      this.active = task;
      void task.finally(() => {
        this.active = null;
      });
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
      await chmod(this.socketPath, 0o600);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
    await this.active;
    this.server = null;
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method !== CommandBrokerControl.Method)
      return this.reply(response, StatusCodes.METHOD_NOT_ALLOWED);
    if (request.headersDistinct["transfer-encoding"])
      return this.reply(response, StatusCodes.BAD_REQUEST);
    const lengths = request.headersDistinct["content-length"];
    const zero = "0";
    if (lengths?.length !== 1 || lengths[0] !== zero)
      return this.reply(response, StatusCodes.BAD_REQUEST);
    const match = CommandBrokerControl.Path.exec(request.url ?? "");
    if (!match) return this.reply(response, StatusCodes.NOT_FOUND);
    const repositoryId = Number(match[1]);
    const issue = Number(match[2]);
    if (repositoryId !== this.repositoryId || !validControlId(issue))
      return this.reply(response, StatusCodes.FORBIDDEN);
    try {
      for await (const chunk of request) {
        if (Buffer.from(chunk).length > 0)
          return this.reply(response, StatusCodes.BAD_REQUEST);
      }
      if (!request.complete)
        return this.reply(response, StatusCodes.BAD_REQUEST);
      await this.provisioner.ensure(issue);
      this.reply(response, StatusCodes.NO_CONTENT);
    } catch {
      this.reply(response, StatusCodes.SERVICE_UNAVAILABLE);
    }
  }

  private reply(response: ServerResponse, status: number): void {
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, { "Content-Length": 0, Connection: "close" });
    response.end();
  }
}
