import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import type { EgressProfile } from "./egress-connect-proxy.js";
import { promisify } from "node:util";

export type EgressSettings = Readonly<{
  egressNetwork: string;
  egressProxy: string;
}>;
const NetworkName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ProxyProtocol = "http:";
const ProxyPort = "3128";
const ProxyRoot = "/";
const GatewayMode = "com.docker.network.bridge.gateway_mode_ipv4";
const Isolated = "isolated";
const Bridge = "bridge";
const run = promisify(execFile);

export function readEgressSettings(
  network: string,
  endpoint: string,
): EgressSettings {
  if (!NetworkName.test(network)) throw new Error("Invalid egress network");
  const proxy = new URL(endpoint);
  if (proxy.protocol !== ProxyProtocol || proxy.port !== ProxyPort)
    throw new Error("Expected HTTP egress proxy on port 3128");
  if (!isIPv4(proxy.hostname))
    throw new Error("Expected static IPv4 proxy endpoint");
  if (proxy.username || proxy.password)
    throw new Error("Proxy credentials are not supported");
  if (proxy.search || proxy.hash) throw new Error("Invalid proxy URL");
  if (proxy.pathname !== ProxyRoot) throw new Error("Invalid proxy path");
  return { egressNetwork: network, egressProxy: proxy.origin };
}

/** Must be an isolated bridge without a bridge-host IP, with the trusted proxy attached. */
export function validateInternalNetwork(
  text: string,
  settings: EgressSettings,
): void {
  const networks = JSON.parse(text) as {
    Name?: string;
    Driver?: string;
    Internal?: boolean;
    EnableIPv6?: boolean;
    Options?: Record<string, string>;
    Containers?: Record<string, { Name?: string; IPv4Address?: string }>;
  }[];
  const network = networks[0];
  if (networks.length !== 1 || network?.Name !== settings.egressNetwork)
    throw new Error("Egress network mismatch");
  if (network.Driver !== Bridge || network.Internal !== true)
    throw new Error("Egress network must be an internal bridge");
  if (network.EnableIPv6 !== false)
    throw new Error("Egress network must disable IPv6");
  if (network.Options?.[GatewayMode] !== Isolated)
    throw new Error("Egress network must use isolated gateway mode");
  const ip = new URL(settings.egressProxy).hostname;
  const proxy = Object.values(network.Containers ?? {}).find(
    (c) => c.Name === settings.egressNetwork + "-proxy",
  );
  if (proxy?.IPv4Address?.split("/")[0] !== ip)
    throw new Error("Trusted proxy missing from isolated network");
}

export async function requireInternalNetwork(
  settings: EgressSettings,
  env: NodeJS.ProcessEnv,
  profile: EgressProfile,
  dockerArgs: readonly string[] = [],
): Promise<void> {
  const result = await run(
    "docker",
    [...dockerArgs, "network", "inspect", settings.egressNetwork],
    { env, timeout: 15000, maxBuffer: 1024 * 1024 },
  );
  validateInternalNetwork(result.stdout, settings);
  const proxy = await run(
    "docker",
    [...dockerArgs, "container", "inspect", settings.egressNetwork + "-proxy"],
    { env, timeout: 15000, maxBuffer: 1024 * 1024 },
  );
  validateProxyContainer(proxy.stdout, profile);
}

export function validateProxyContainer(
  text: string,
  profile: EgressProfile,
): void {
  const containers = JSON.parse(text) as {
    State?: { Running?: boolean };
    Config?: { Labels?: Record<string, string> };
  }[];
  const proxy = containers[0];
  if (containers.length !== 1 || proxy?.State?.Running !== true)
    throw new Error("Egress proxy is not running");
  if (proxy.Config?.Labels?.["air.egress.profile"] !== profile)
    throw new Error("Egress proxy profile mismatch");
}
