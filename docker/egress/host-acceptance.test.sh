#!/usr/bin/env bash
# Shell orchestration contract tests; no Docker daemon or network required.
set -euo pipefail
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cp "$source_dir/host-acceptance.sh" "$root/"
mkdir "$root/bin"
export TRACE="$root/trace"
export PATH="$root/bin:$PATH"
cat > "$root/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'image inspect') printf 'sha256:%064d\n' 0 ;;
  'version --format') echo engine=fixture ;;
  'compose version') echo fixture ;;
  'rm -fv') echo "remove $3" >> "$TRACE"; [[ "${FAIL_CLEANUP:-}" != yes ]] ;;
  'network rm') echo "network $3" >> "$TRACE" ;;
  *) exit 99 ;;
esac
STUB
chmod +x "$root/bin/docker"
cat > "$root/start.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "start $4 $1" >> "$TRACE"
[[ "${FAIL_START:-}" != "$4" ]]
STUB
cat > "$root/smoke.sh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "probe $4 $1 $5" >> "$TRACE"
[[ "${FAIL_PROBE:-}" != "$4" ]]
STUB
run() {
  bash "$root/host-acceptance.sh" fixture 172.30.52.0/24 172.30.52.2 172.30.53.0/24 172.30.53.2
}
# Arrange / Act / Assert: success distinguishes partial acceptance.
: > "$TRACE"
run > "$root/out"
grep -q 'PASS: credential-free egress probes and cleanup' "$root/out"
grep -q 'NOT TESTED:' "$root/out"
grep -q 'probe agent .* 172.30.53.2' "$TRACE"
grep -q 'probe registry .* 172.30.52.2' "$TRACE"
test "$(grep -c '^remove ' "$TRACE")" = 2
test "$(grep -c '^network ' "$TRACE")" = 2

# A failed probe fails closed and still cleans both resources.
: > "$TRACE"
if FAIL_PROBE=agent run > "$root/out" 2>&1; then exit 1; fi
grep -q 'FAIL: egress acceptance' "$root/out"
! grep -q 'PASS: credential-free' "$root/out"
test "$(grep -c '^remove ' "$TRACE")" = 2

# A partial startup cleans only the successfully created network.
: > "$TRACE"
if FAIL_START=registry run > "$root/out" 2>&1; then exit 1; fi
test "$(grep -c '^remove ' "$TRACE")" = 1
grep -q '^remove .*agent-proxy$' "$TRACE"

# Cleanup failure cannot return PASS.
: > "$TRACE"
if FAIL_CLEANUP=yes run > "$root/out" 2>&1; then exit 1; fi
grep -q 'FAIL: egress acceptance' "$root/out"
! grep -q 'PASS: credential-free' "$root/out"
echo "Host acceptance orchestration tests passed."
