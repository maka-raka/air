import { chmod, lstat } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isAbsolute, join } from "node:path";
import { StatusCodes } from "http-status-codes";
import {
  IngressResult,
  TrustedBundleIngress,
  type BundleSubmissionPort,
} from "../adapters/local/trusted-bundle-ingress.js";
import { PushBundleProtocol } from "../adapters/local/push-bundle-protocol.js";

import {
  BrokerIdentityProtocol,
  BrokerKind,
  type BrokerIdentity,
} from "../adapters/local/broker-identity-protocol.js";

const PrivateDirectory = 0o700;
const PrivateSocket = 0o600;
const PermissionMask = 0o777;

const Status: Record<IngressResult, number> = {
  [IngressResult.Published]: StatusCodes.NO_CONTENT,
  [IngressResult.Held]: StatusCodes.ACCEPTED,
  [IngressResult.Denied]: StatusCodes.FORBIDDEN,
  [IngressResult.Invalid]: StatusCodes.BAD_REQUEST,
  [IngressResult.Busy]: StatusCodes.TOO_MANY_REQUESTS,
  [IngressResult.Unavailable]: StatusCodes.SERVICE_UNAVAILABLE,
};

export type TrustedBundleSocketOptions = Readonly<{
  socketDirectory: string;
  ingressDirectory: string;
  repositoryId: number;
}>;

/**
 * The trusted operator owns both private directories and all their ancestors.
 * Deploy only across a separately reviewed container/OS boundary exposing
 * the socket alone, never the broker process, credentials or host directories.
 */
export class TrustedBundlePushSocketServer {
  readonly socketPath: string;
  private readonly ingress: TrustedBundleIngress;
  private readonly socketDirectory: string;
  private readonly identity: BrokerIdentity;
  private readonly active = new Set<Promise<void>>();
  private server: Server | null = null;

  constructor(
    options: TrustedBundleSocketOptions,
    broker: BundleSubmissionPort,
  ) {
    if (!isAbsolute(options.socketDirectory))
      throw new Error("Socket directory must be absolute");
    this.socketDirectory = options.socketDirectory;
    this.identity = {
      kind: BrokerKind.Push,
      repositoryId: options.repositoryId,
    };
    this.socketPath = join(this.socketDirectory, "push.sock");
    this.ingress = new TrustedBundleIngress(
      options.ingressDirectory,
      options.repositoryId,
      broker,
    );
  }

  async start(): Promise<void> {
    await this.verifySocketDirectory();
    if (this.server) throw new Error("Push listener already started");
    const server = createServer({
      maxHeaderSize: 4096,
      headersTimeout: 5_000,
      requestTimeout: 30_000,
      connectionsCheckingInterval: 1_000,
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

  private async verifySocketDirectory(): Promise<void> {
    const info = await lstat(this.socketDirectory);
    if (!info.isDirectory()) throw new Error("Invalid socket directory");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Socket directory is not private");
    if (process.getuid === undefined || process.getuid() !== info.uid)
      throw new Error("Socket directory is not owned");
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (
        request.method === BrokerIdentityProtocol.Method &&
        request.url === BrokerIdentityProtocol.Path
      ) {
        return this.reply(
          response,
          StatusCodes.OK,
          Buffer.from(JSON.stringify(this.identity)),
        );
      }
      const status = await this.dispatch(request);
      this.reply(response, status);
    } catch {
      this.reply(response, StatusCodes.SERVICE_UNAVAILABLE);
    }
  }

  private async dispatch(request: IncomingMessage): Promise<number> {
    if (request.method !== PushBundleProtocol.Method)
      return StatusCodes.METHOD_NOT_ALLOWED;
    if (request.url !== PushBundleProtocol.Path) return StatusCodes.NOT_FOUND;
    if (request.headersDistinct["transfer-encoding"])
      return StatusCodes.BAD_REQUEST;
    if (this.header(request, "content-type") !== PushBundleProtocol.MediaType)
      return StatusCodes.UNSUPPORTED_MEDIA_TYPE;
    const sizeText = this.header(request, "content-length");
    if (!sizeText || !/^[1-9][0-9]*$/.test(sizeText))
      return StatusCodes.BAD_REQUEST;
    const size = Number(sizeText);
    if (size > PushBundleProtocol.MaxBundleBytes)
      return StatusCodes.REQUEST_TOO_LONG;
    const metadata = this.metadata(request);
    if (!metadata) return StatusCodes.BAD_REQUEST;
    const result = await this.ingress.submit(metadata, size, request);
    return Status[result];
  }

  private metadata(request: IncomingMessage): unknown {
    const header = this.header(request, PushBundleProtocol.MetadataHeader);
    if (!header) return null;
    if (Buffer.byteLength(header) > PushBundleProtocol.MaxMetadataBytes)
      return null;
    try {
      return JSON.parse(header) as unknown;
    } catch {
      return null;
    }
  }

  private header(request: IncomingMessage, name: string): string | undefined {
    const values = request.headersDistinct[name];
    if (values?.length !== 1) return undefined;
    return values[0];
  }

  private reply(
    response: ServerResponse,
    status: number,
    body: Buffer = Buffer.alloc(0),
  ): void {
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, {
      "Content-Type": BrokerIdentityProtocol.MediaType,
      "Content-Length": body.length,
      Connection: "close",
    });
    response.end(body);
  }
}
