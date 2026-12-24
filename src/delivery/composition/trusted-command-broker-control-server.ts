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
  validLaunchAttempt,
  retainedIssueIds,
  verifyControlDirectory,
} from "../adapters/local/command-broker-control.js";

type Provisioner = Readonly<{
  sealForDrain(): void;
  ensure(issue: number, attempt: string): Promise<string>;
  confirm(issue: number, attempt: string): void;
  beginReconciliation(snapshot: string): void;
  reconcile(snapshot: string, retained: readonly number[]): Promise<void>;
}>;
const DecimalLength = /^(0|[1-9][0-9]*)$/;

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
    if (lengths?.length !== 1 || !DecimalLength.test(lengths[0]))
      return this.reply(response, StatusCodes.BAD_REQUEST);
    const size = Number(lengths[0]);
    if (size > CommandBrokerControl.MaxSnapshotBytes)
      return this.reply(response, StatusCodes.REQUEST_TOO_LONG);
    const path = request.url ?? "";
    const seal = CommandBrokerControl.SealPath.exec(path);
    const reconcile = CommandBrokerControl.ReconcilePath.exec(path);
    const launch = CommandBrokerControl.Path.exec(path);
    const management = seal ?? reconcile ?? launch;
    if (!management) return this.reply(response, StatusCodes.NOT_FOUND);
    const repositoryId = Number(seal?.[1] ?? reconcile?.[2] ?? launch?.[2]);
    if (repositoryId !== this.repositoryId)
      return this.reply(response, StatusCodes.FORBIDDEN);
    try {
      if (seal) return await this.seal(request, response, size);
      if (reconcile) {
        await this.reconcile(request, reconcile, size);
        return this.reply(response, StatusCodes.NO_CONTENT);
      }
      if (!launch) return this.reply(response, StatusCodes.NOT_FOUND);
      if (size !== 0) return this.reply(response, StatusCodes.BAD_REQUEST);
      await this.readBody(request, 0);
      const issue = Number(launch[3]);
      const attempt = launch[4];
      if (!validControlId(issue) || !validLaunchAttempt(attempt))
        return this.reply(response, StatusCodes.FORBIDDEN);
      if (launch[1] === CommandBrokerControl.Ensure)
        await this.provisioner.ensure(issue, attempt);
      else this.provisioner.confirm(issue, attempt);
      this.reply(response, StatusCodes.NO_CONTENT);
    } catch {
      this.reply(response, StatusCodes.SERVICE_UNAVAILABLE);
    }
  }

  private async seal(
    request: IncomingMessage,
    response: ServerResponse,
    size: number,
  ): Promise<void> {
    if (size !== 0) return this.reply(response, StatusCodes.BAD_REQUEST);
    await this.readBody(request, 0);
    this.provisioner.sealForDrain();
    this.reply(response, StatusCodes.NO_CONTENT);
  }

  private async reconcile(
    request: IncomingMessage,
    match: RegExpExecArray,
    size: number,
  ): Promise<void> {
    const snapshot = match[3];
    if (!validLaunchAttempt(snapshot)) throw new Error("Invalid snapshot ID");
    const body = await this.readBody(request, size);
    if (match[1] === CommandBrokerControl.Snapshot) {
      this.beginReconciliation(snapshot, body);
      return;
    }
    await this.provisioner.reconcile(
      snapshot,
      retainedIssueIds(JSON.parse(body)),
    );
  }

  private beginReconciliation(snapshot: string, body: string): void {
    if (body.length !== 0) throw new Error("Unexpected snapshot body");
    this.provisioner.beginReconciliation(snapshot);
  }

  private async readBody(
    request: IncomingMessage,
    size: number,
  ): Promise<string> {
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk);
      received += bytes.length;
      if (received > size) throw new Error("Oversized control body");
      chunks.push(bytes);
    }
    if (received !== size || !request.complete)
      throw new Error("Incomplete control body");
    return Buffer.concat(chunks).toString();
  }

  private reply(response: ServerResponse, status: number): void {
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, { "Content-Length": 0, Connection: "close" });
    response.end();
  }
}
