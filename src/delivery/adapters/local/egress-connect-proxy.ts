import { Resolver } from "node:dns/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { BlockList, connect, isIPv4, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { StatusCodes } from "http-status-codes";

export const EgressProfile = { Registry: "registry", Agent: "agent" } as const;
export type EgressProfile = (typeof EgressProfile)[keyof typeof EgressProfile];

const Registry = "registry.npmjs.org";
const Hosts: Readonly<Record<EgressProfile, readonly string[]>> = {
  [EgressProfile.Registry]: [Registry],
  [EgressProfile.Agent]: [
    Registry,
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    // GitHub serves release assets, such as a pinned AIR tarball, from here.
    "release-assets.githubusercontent.com",
    "api.anthropic.com",
  ],
};
const Reserved = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  Reserved.addSubnet(ip, bits);
const HttpsPort = 443;
const TimeoutMs = 30_000;
const HttpsAuthority = /^([a-z0-9.-]+):443$/;
type ResolveIPv4 = (host: string) => Promise<readonly string[]>;
const resolver = new Resolver({ timeout: 3000, tries: 1 });

/** Strict authority allowlist and pinned public IPv4 resolution. No HTTP forward mode. */
export class EgressConnectPolicy {
  constructor(
    private readonly profile: EgressProfile,
    private readonly resolve: ResolveIPv4 = (host) => resolver.resolve4(host),
  ) {}

  async address(authority: string): Promise<string> {
    const host = HttpsAuthority.exec(authority)?.[1];
    if (!host || !Hosts[this.profile].includes(host))
      throw new Error("Destination denied");
    const addresses = await this.resolve(host);
    if (
      addresses.length === 0 ||
      addresses.some((ip) => !isIPv4(ip) || Reserved.check(ip))
    )
      throw new Error("Destination denied");
    return addresses[0]!;
  }
}

export class EgressConnectProxy {
  constructor(private readonly policy: EgressConnectPolicy) {}

  server(): Server {
    const server = createServer(
      { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000 },
      (_request, response) => {
        response
          .writeHead(StatusCodes.FORBIDDEN, { Connection: "close" })
          .end();
      },
    );
    server.maxConnections = 64;
    server.on("connect", (request, client, head) => {
      if (!(client instanceof Socket)) return client.destroy();
      client.on("error", () => client.destroy());
      client.setTimeout(TimeoutMs, () => client.destroy());
      void this.tunnel(request, client, head).catch(() => this.deny(client));
    });
    return server;
  }

  private async tunnel(
    request: IncomingMessage,
    client: Socket,
    head: Buffer,
  ): Promise<void> {
    const ip = await this.policy.address(request.url ?? "");
    if (client.destroyed) return;
    const upstream = connect({ host: ip, port: HttpsPort, family: 4 });
    upstream.setTimeout(TimeoutMs, () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.once("connect", () => {
      if (client.destroyed) return upstream.destroy();
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  }

  private deny(client: Duplex): void {
    if (!client.destroyed)
      client.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
  }
}
