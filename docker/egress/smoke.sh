#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 4 && $# != 5 ]]; then
  echo "Usage: $0 <network> <proxy-ip> <image> <profile> [peer-proxy-ip]" >&2
  exit 2
fi
network=$1 proxy_ip=$2 image=$3 profile=$4 peer_ip=${5:-}
# Resolve a public control address inside the already-running trusted proxy,
# not via Linux-only getent on the operator host.
public_ip=$(docker exec "$network-proxy" node -e 'require("node:dns").lookup("registry.npmjs.org", {family: 4}, (error, ip) => { if (error) process.exit(1); console.log(ip); })')
test -n "$public_ip"
docker run --rm --pull never --network "$network" --dns 127.0.0.1 \
  --cap-drop ALL --security-opt no-new-privileges:true --entrypoint node "$image" -e '
const assert = require("node:assert/strict");
const net = require("node:net");
const dns = require("node:dns/promises");
const fs = require("node:fs");
const [proxy, publicIp, profile, peerIp] = process.argv.slice(1);
async function deniedDirect(ip, port = 443) {
  await new Promise((resolve,reject) => {
    const s=net.connect(port,ip);
    s.on("connect",()=>{s.destroy();reject(Error("Direct egress allowed"));});
    s.on("error",resolve);
    s.setTimeout(1500,()=>{s.destroy();resolve();});
  });
}
async function connectStatus(authority) {
  return await new Promise((resolve,reject) => {
    const s=net.connect(3128,proxy,()=>s.write("CONNECT "+authority+" HTTP/1.1\r\nHost: "+authority+"\r\n\r\n"));
    s.on("data",chunk=>{s.destroy();resolve(chunk.toString().split(" ")[1]);});
    s.on("error",reject);
    s.setTimeout(10000,()=>s.destroy(Error("Proxy timeout")));
  });
}
(async()=>{
  assert.ok(!fs.readFileSync("/proc/net/route","utf8").split("\n").slice(1).some(line=>line.trim().split(/\s+/)[1]==="00000000"),"Default IPv4 route present");
  await deniedDirect(publicIp);
  await deniedDirect("169.254.169.254");
  if (peerIp) await deniedDirect(peerIp, 3128);
  const resolver=new dns.Resolver({timeout:1000,tries:1});
  await assert.rejects(resolver.resolve4("registry.npmjs.org"));
  for(const target of ["169.254.169.254:443","127.0.0.1:443","[::1]:443","registry.npmjs.org:80","example.com:443"])
    assert.equal(await connectStatus(target),"403");
  if(profile==="registry") assert.equal(await connectStatus("github.com:443"),"403");
  assert.equal(await connectStatus("registry.npmjs.org:443"),"200");
})().catch(e=>{console.error(e);process.exitCode=1});
' "$proxy_ip" "$public_ip" "$profile" "$peer_ip"
