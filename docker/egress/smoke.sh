#!/usr/bin/env bash
set -euo pipefail
network=$1 proxy_ip=$2 image=$3 profile=$4
# Verify the denied socket path on the same known public registry IP that the host can resolve.
public_ip=$(getent ahostsv4 registry.npmjs.org | awk 'NR==1 {print $1}')
test -n "$public_ip"
docker run --rm --pull never --network "$network" --dns 127.0.0.1 \
  --cap-drop ALL --security-opt no-new-privileges:true --entrypoint node "$image" -e '
const assert = require("node:assert/strict");
const net = require("node:net");
const dns = require("node:dns/promises");
const fs = require("node:fs");
const [proxy, publicIp, profile] = process.argv.slice(1);
async function deniedDirect(ip) {
  await new Promise((resolve,reject) => {
    const s=net.connect(443,ip);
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
  const resolver=new dns.Resolver({timeout:1000,tries:1});
  await assert.rejects(resolver.resolve4("registry.npmjs.org"));
  for(const target of ["169.254.169.254:443","127.0.0.1:443","[::1]:443","registry.npmjs.org:80","example.com:443"])
    assert.equal(await connectStatus(target),"403");
  if(profile==="registry") assert.equal(await connectStatus("github.com:443"),"403");
  assert.equal(await connectStatus("registry.npmjs.org:443"),"200");
})().catch(e=>{console.error(e);process.exitCode=1});
' "$proxy_ip" "$public_ip" "$profile"
