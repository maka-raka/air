#!/usr/bin/env node
import { isIPv4 } from "node:net";
import {
  EgressConnectPolicy,
  EgressConnectProxy,
  EgressProfile,
} from "../adapters/local/egress-connect-proxy.js";
import { isEntryPoint } from "./config.js";

export function readProxyArgs(args: readonly string[]) {
  const [profile, bind] = args;
  if (args.length !== 2 || !bind)
    throw new Error("Expected profile and static bind IP");
  if (profile !== EgressProfile.Registry && profile !== EgressProfile.Agent)
    throw new Error("Invalid proxy profile");
  if (!isIPv4(bind) || bind.startsWith("0."))
    throw new Error("Expected explicit IPv4 bind address");
  return { profile, bind };
}

if (isEntryPoint(import.meta.url)) {
  const { profile, bind } = readProxyArgs(process.argv.slice(2));
  new EgressConnectProxy(new EgressConnectPolicy(profile))
    .server()
    .listen(3128, bind);
}
