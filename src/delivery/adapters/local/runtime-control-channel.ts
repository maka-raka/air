import { createHash } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import {
  createServer,
  request,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { StatusCodes } from "http-status-codes";
import {
  RuntimeAction,
  RuntimeControl,
} from "../../application/runtime-control.js";

const Get = "GET";
const Post = "POST";
const Timeout = 3000;
const Limit = 8192;
const Private = 0o600;
const NoBody = "0";
const Missing = "ENOENT";
const Unestablished = "Cannot establish private runtime control";
const Unavailable =
  "Managed ownership present; live control unavailable. Reconcile manually.";

export class RuntimeControlChannel {
  private readonly prefix: string;
  private server?: Server;

  constructor(
    private readonly socket: string,
    repositoryId: number,
    checkout: string,
  ) {
    const scope = createHash("sha256").update(checkout).digest("hex");
    this.prefix = "/v1/" + repositoryId + "/" + scope + "/";
  }

  async open(control: RuntimeControl): Promise<void> {
    await this.requireAbsentEndpoint();
    const server = createServer((req, res) => this.handle(control, req, res));
    server.setTimeout(Timeout, (connection) => connection.destroy());
    server.headersTimeout = Timeout;
    server.requestTimeout = Timeout;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socket, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.server = server;
    try {
      await chmod(this.socket, Private);
      await this.verifySocket();
    } catch {
      await this.close();
      throw new Error(Unestablished);
    }
  }

  // macOS binds through a dangling symlink and close() then unlinks the
  // link, so any existing entry is refused before listening.
  private async requireAbsentEndpoint(): Promise<void> {
    try {
      await lstat(this.socket);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Missing) return;
      throw new Error(Unestablished);
    }
    throw new Error(Unestablished);
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    });
    this.server = undefined;
  }

  private handle(
    control: RuntimeControl,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const action = Object.values(RuntimeAction).find(
      (item) => req.url === this.prefix + item,
    );
    if (!action || req.method !== this.method(action)) {
      res.writeHead(StatusCodes.NOT_FOUND).end();
      return;
    }
    if (req.headers["transfer-encoding"] !== undefined || this.hasBody(req)) {
      res.writeHead(StatusCodes.BAD_REQUEST).end();
      return;
    }
    res.writeHead(StatusCodes.OK, {
      "content-type": "text/plain",
      connection: "close",
    });
    res.end(control.execute(action));
  }

  private hasBody(req: IncomingMessage): boolean {
    const length = req.headers["content-length"];
    return length !== undefined && length !== NoBody;
  }

  private method(action: RuntimeAction): string {
    return action === RuntimeAction.Down ? Post : Get;
  }

  private async verifySocket(): Promise<void> {
    const info = await lstat(this.socket);
    if (!info.isSocket() || info.uid !== process.getuid?.())
      throw new Error(Unavailable);
    if ((info.mode & 0o777) !== Private) throw new Error(Unavailable);
  }

  async execute(action: RuntimeAction): Promise<string> {
    try {
      await this.verifySocket();
      return await this.exchange(action);
    } catch {
      throw new Error(Unavailable);
    }
  }

  private exchange(action: RuntimeAction): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          path: this.prefix + action,
          method: this.method(action),
          // No reusable connection or proxy.
          agent: false,
          headers: { connection: "close" },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (part: string) => {
            body += part;
            if (body.length > Limit) req.destroy(new Error(Unavailable));
          });
          res.on("error", reject);
          res.on("end", () => {
            if (
              res.statusCode !== StatusCodes.OK ||
              !RuntimeControl.validReply(action, body)
            ) {
              reject(new Error(Unavailable));
              return;
            }
            resolve(body);
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error(Unavailable)),
        Timeout,
      );
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end();
    });
  }
}
