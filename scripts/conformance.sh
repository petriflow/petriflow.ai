#!/usr/bin/env bash
# Container conformance check for the Petriflow MCP image (deployment contract, docs/operations/deployment-contract.md).
#
#   scripts/conformance.sh <image>
#
# Runs the image the way a hardened cluster would: read-only root filesystem, numeric uid 1000:1000, all capabilities
# dropped, no-new-privileges, tmpfs on the writable paths, started from "/" (not /app). Prints PASS/FAIL per check and
# exits 1 when any check fails. Auto-detects podman or docker (override with CONTAINER_RUNTIME=...). Needs curl and awk on
# the host. It starts three containers and removes both (and their anonymous volumes) on exit.
#
# Environment: SHUTDOWN_DELAY_MS (default 5000) and SHUTDOWN_GRACE_MS (default 25000) are passed to the container and
# define the stop deadline (delay + grace + 3 s); READY_TIMEOUT (seconds, default 90) bounds the warm-up wait.
set -u

IMAGE="${1:-}"
if [ -z "$IMAGE" ]; then echo "usage: $0 <image>" >&2; exit 2; fi
RUNTIME="${CONTAINER_RUNTIME:-}"
if [ -z "$RUNTIME" ]; then
  if command -v podman >/dev/null 2>&1; then RUNTIME=podman
  elif command -v docker >/dev/null 2>&1; then RUNTIME=docker
  else echo "neither podman nor docker found" >&2; exit 2; fi
fi
command -v curl >/dev/null 2>&1 || { echo "curl is required on the host" >&2; exit 2; }

DELAY_MS="${SHUTDOWN_DELAY_MS:-5000}"
GRACE_MS="${SHUTDOWN_GRACE_MS:-25000}"
READY_TIMEOUT="${READY_TIMEOUT:-90}"
SUFFIX="$$-$(date +%s)"
MAIN="petriflow-conf-${SUFFIX}"
ISOLATED="petriflow-conf-nonet-${SUFFIX}"
WRITES="petriflow-conf-writes-${SUFFIX}"
FAILURES=0
CHECKS=0

cleanup() {
  "$RUNTIME" rm -f -v "$MAIN" "$ISOLATED" "$WRITES" >/dev/null 2>&1 || true
}
trap cleanup EXIT

pass() { CHECKS=$((CHECKS + 1)); echo "PASS  $1"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL  $1${2:+ -- $2}"; }
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected '$2', got '$3'"; fi
}
info() { echo "      $1"; }
now() { date +%s.%N; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }

# Hardening flags every container of this script gets. tmpfs is mode 1777 because podman cannot set a tmpfs owner.
HARDEN=(--read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges)
WRITABLE=(--tmpfs /tmp:rw,mode=1777 --tmpfs /app/storage:rw,mode=1777 --tmpfs /app/batches:rw,mode=1777)

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
mcp() { # mcp <public port> <json body>
  curl -s --max-time 30 -X POST "http://127.0.0.1:$1/mcp" \
    -H 'accept: application/json, text/event-stream' -H 'content-type: application/json' -d "$2"
}
host_port() { "$RUNTIME" port "$1" "$2/tcp" 2>/dev/null | head -1 | awk -F: '{print $NF}'; }

echo "Image: $IMAGE   runtime: $RUNTIME"
echo

# ---------------------------------------------------------------------------------------------------------------
echo "== container 1: hardened, started from / with an absolute entry path"
"$RUNTIME" run -d --name "$MAIN" "${HARDEN[@]}" "${WRITABLE[@]}" --workdir / \
  -e "SHUTDOWN_DELAY_MS=$DELAY_MS" -e "SHUTDOWN_GRACE_MS=$GRACE_MS" \
  -p 127.0.0.1::3000 -p 127.0.0.1::9090 \
  "$IMAGE" node --enable-source-maps /app/dist/ts/index.js >/dev/null || { echo "could not start the container" >&2; exit 2; }
PUBLIC="$(host_port "$MAIN" 3000)"
INTERNAL="$(host_port "$MAIN" 9090)"
STARTED="$(now)"

READY=no
for _ in $(seq 1 "$((READY_TIMEOUT * 2))"); do
  if [ "$(http_code "http://127.0.0.1:$INTERNAL/ready")" = 200 ]; then READY=yes; break; fi
  if [ "$("$RUNTIME" inspect -f '{{.State.Running}}' "$MAIN" 2>/dev/null)" != true ]; then break; fi
  sleep 0.5
done
check "internal :9090 /ready becomes 200 (warm-up $(elapsed "$STARTED" "$(now)") s)" yes "$READY"
if [ "$READY" != yes ]; then
  echo "--- container log"; "$RUNTIME" logs "$MAIN" 2>&1 | tail -20
  echo; echo "RESULT: FAIL ($((FAILURES)) of $CHECKS checks) -- the container never became ready"; exit 1
fi

check "internal :9090 /health is 200" 200 "$(http_code "http://127.0.0.1:$INTERNAL/health")"
check "public :3000 landing page is 200" 200 "$(http_code "http://127.0.0.1:$PUBLIC/")"
LIST="$(mcp "$PUBLIC" '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
case "$LIST" in *validate_action*) pass "public :3000 /mcp tools/list answers and lists validate_action" ;; *) fail "public :3000 /mcp tools/list" "${LIST:0:200}" ;; esac
for path in /health /ready /metrics /admin/petriflow/sync; do
  check "public :3000 $path is 404 (internal-only)" 404 "$(http_code "http://127.0.0.1:$PUBLIC$path")"
done

# validate_action: this is where the JVM/Groovy temp-file needs would show up on a read-only root.
VALID="$(mcp "$PUBLIC" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"validate_action","arguments":{"definition":"def x = 1"}}}')"
case "$VALID" in *'"valid":true'*) pass "validate_action accepts a valid action in the read-only container" ;; *) fail "validate_action valid" "${VALID:0:200}" ;; esac
INVALID="$(mcp "$PUBLIC" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"validate_action","arguments":{"definition":"def x = ("}}}')"
case "$INVALID" in *'"valid":false'*) pass "validate_action reports a compile error in the read-only container" ;; *) fail "validate_action invalid" "${INVALID:0:200}" ;; esac
EXPLOIT="$(mcp "$PUBLIC" '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"validate_action","arguments":{"definition":"@groovy.transform.ASTTest(value={ new File(\"/tmp/pwned\").text = \"x\" })\ndef x = 1"}}}')"
case "$EXPLOIT" in *'"valid":false'*) pass "annotation exploit is refused" ;; *) fail "annotation exploit" "${EXPLOIT:0:200}" ;; esac
check "exploit left no /tmp/pwned" "" "$("$RUNTIME" exec "$MAIN" sh -c 'ls /tmp/pwned 2>/dev/null')"

# Packaging: one-shot with validation (JVM again) and a whole batch (exercises /app/batches).
PROCESS='<document><id>app/p1</id><version>1.0.0</version><initials>ABC</initials><title>T</title><transition><id>t1</id><x>0</x><y>0</y><label>T</label></transition></document>'
SCRATCH="$(mktemp -d)"
printf '%s' "$PROCESS" > "$SCRATCH/p1.xml"
check "one-shot package with validate=true answers 200" 200 "$(curl -s -o "$SCRATCH/out.zip" -w '%{http_code}' --max-time 60 \
  -F appId=app -F name=App -F version=1.0.0 -F validate=true -F "files=@$SCRATCH/p1.xml;filename=p1.xml" "http://127.0.0.1:$PUBLIC/applications/package")"
BATCH="$(curl -s --max-time 30 -F appId=app -F name=App -F version=1.0.0 "http://127.0.0.1:$PUBLIC/applications/package/batches")"
BATCH_ID="$(printf '%s' "$BATCH" | sed -n 's/.*"batchId":"\([^"]*\)".*/\1/p')"
if [ -n "$BATCH_ID" ]; then
  check "batch: add a process" 200 "$(http_code -F "files=@$SCRATCH/p1.xml;filename=p1.xml" "http://127.0.0.1:$PUBLIC/applications/package/batches/$BATCH_ID/processes")"
  check "batch: complete returns the zip" 200 "$(http_code -X POST "http://127.0.0.1:$PUBLIC/applications/package/batches/$BATCH_ID/complete")"
else
  fail "batch: create" "${BATCH:0:200}"
fi
# A batch left open on purpose, so a file exists under /app/batches when the writes are listed below.
curl -s -o /dev/null --max-time 30 -F appId=app -F name=App -F version=1.0.0 "http://127.0.0.1:$PUBLIC/applications/package/batches"
rm -rf "$SCRATCH"

echo
echo "== identity, privileges, working directory"
check "container user is uid 1000" 1000 "$("$RUNTIME" exec "$MAIN" id -u)"
PROCESS_UIDS="$("$RUNTIME" exec "$MAIN" sh -c 'for f in /proc/[0-9]*/status; do awk "/^Uid:/{print \$2}" "$f" 2>/dev/null; done | sort -u | tr "\n" " "')"
check "every process in the container runs as uid 1000" "1000 " "$PROCESS_UIDS"
check "PID 1 is tini" tini "$("$RUNTIME" exec "$MAIN" cat /proc/1/comm)"
check "effective capabilities are empty" 0000000000000000 "$("$RUNTIME" exec "$MAIN" sh -c 'awk "/^CapEff:/{print \$2}" /proc/1/status')"
check "no_new_privs is set" 1 "$("$RUNTIME" exec "$MAIN" sh -c 'awk "/^NoNewPrivs:/{print \$2}" /proc/1/status')"
NODE_CWD="$("$RUNTIME" exec "$MAIN" sh -c 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null | grep -q "dist/ts/index.js" && readlink $p/cwd; done | head -1')"
check "server runs with working directory / (paths do not depend on /app)" / "$NODE_CWD"
check "root filesystem is read-only" yes "$("$RUNTIME" exec "$MAIN" sh -c 'touch /app/probe 2>/dev/null && echo no || echo yes')"

echo
echo "== writes and outbound connections"
DIFF="$("$RUNTIME" diff "$MAIN" 2>/dev/null | awk '{print $2}' | grep -v -E '^/etc(/(hosts|hostname|resolv.conf))?$' || true)"
check "image layer is untouched (runtime diff empty; /etc/hosts-style injections ignored)" "" "$DIFF"
[ -n "$DIFF" ] && info "changed: $(echo "$DIFF" | tr '\n' ' ')"
WRITTEN="$("$RUNTIME" exec "$MAIN" sh -c 'find /tmp /app/storage /app/batches -mindepth 1 2>/dev/null')"
UNDOCUMENTED="$(printf '%s\n' "$WRITTEN" | grep -v -E '^(/tmp/hsperfdata_[^/]+(/[0-9]+)?|/app/storage(/.*)?|/app/batches(/.*)?)?$' || true)"
check "files in the writable paths are only the documented ones" "" "$UNDOCUMENTED"
[ -n "$UNDOCUMENTED" ] && info "unexpected: $(echo "$UNDOCUMENTED" | tr '\n' ' ')"
info "written: /tmp: $(printf '%s\n' "$WRITTEN" | grep -c '^/tmp/') entries ($(printf '%s\n' "$WRITTEN" | grep '^/tmp/' | sed 's|/[0-9]*$||' | sort -u | tr '\n' ' '))"
info "written: /app/storage: $(printf '%s\n' "$WRITTEN" | grep -c '^/app/storage/') entries; /app/batches: $(printf '%s\n' "$WRITTEN" | grep -c '^/app/batches/') entries"
LOGS="$("$RUNTIME" logs "$MAIN" 2>&1)"
FS_ERRORS="$(printf '%s\n' "$LOGS" | grep -a -c -E 'EROFS|EACCES|EPERM|[Rr]ead-only file system|[Pp]ermission denied' || true)"
check "no read-only/permission errors in the log" 0 "$FS_ERRORS"
# Outbound = an established connection whose local port is not one of ours (3000 = 0BB8, 9090 = 2382).
OUTBOUND="$("$RUNTIME" exec "$MAIN" sh -c 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null' | awk 'NR > 0 && $4 == "01" { split($2, l, ":"); if (l[2] != "0BB8" && l[2] != "2382") print $3 }' | tr '\n' ' ')"
check "no outbound TCP connection exists (LOCAL mode)" "" "${OUTBOUND% }"
NET_ERRORS="$(printf '%s\n' "$LOGS" | grep -a -c -E 'ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|fetch failed' || true)"
check "no network errors in the log" 0 "$NET_ERRORS"

echo
echo "== SIGTERM timeline (delay ${DELAY_MS} ms + grace ${GRACE_MS} ms + 3 s)"
LIMIT="$(awk -v d="$DELAY_MS" -v g="$GRACE_MS" 'BEGIN { printf "%.1f", (d + g) / 1000 + 3 }')"
STOP_START="$(now)"
"$RUNTIME" stop -t "$(awk -v l="$LIMIT" 'BEGIN { printf "%d", l + 20 }')" "$MAIN" >/dev/null 2>&1
STOP_SECONDS="$(elapsed "$STOP_START" "$(now)")"
EXIT_CODE="$("$RUNTIME" inspect -f '{{.State.ExitCode}}' "$MAIN" 2>/dev/null)"
check "container exit code after stop is 0" 0 "$EXIT_CODE"
if awk -v s="$STOP_SECONDS" -v l="$LIMIT" 'BEGIN { exit !(s <= l) }'; then pass "stop completed in ${STOP_SECONDS} s (limit ${LIMIT} s)"; else fail "stop completed within ${LIMIT} s" "took ${STOP_SECONDS} s"; fi
SHUTDOWN_LOG="$("$RUNTIME" logs "$MAIN" 2>&1 | grep -a -o -E 'shutdown\.[a-z]+' | sort -u | tr '\n' ' ')"
info "shutdown events: ${SHUTDOWN_LOG:-none logged}"

echo
echo "== container 2: no network at all, the image's own default command and working directory"
"$RUNTIME" run -d --name "$ISOLATED" "${HARDEN[@]}" "${WRITABLE[@]}" --network none "$IMAGE" >/dev/null || { fail "start the --network none container"; echo "RESULT: FAIL"; exit 1; }
ISOLATED_READY=no
CHECK_READY="fetch('http://127.0.0.1:9090/ready').then(r => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"
for _ in $(seq 1 "$((READY_TIMEOUT * 2))"); do
  if "$RUNTIME" exec "$ISOLATED" node -e "$CHECK_READY" >/dev/null 2>&1; then ISOLATED_READY=yes; break; fi
  if [ "$("$RUNTIME" inspect -f '{{.State.Running}}' "$ISOLATED" 2>/dev/null)" != true ]; then break; fi
  sleep 0.5
done
check "with --network none the server becomes ready (no outbound dependency in LOCAL mode)" yes "$ISOLATED_READY"
CALL="fetch('http://127.0.0.1:3000/mcp',{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'validate_action',arguments:{definition:'def x = 1'}}})}).then(r=>r.text()).then(t=>process.exit(t.includes('\"valid\":true')?0:1),()=>process.exit(1))"
if "$RUNTIME" exec "$ISOLATED" node -e "$CALL" >/dev/null 2>&1; then pass "with --network none validate_action works"; else fail "with --network none validate_action works"; fi
ISOLATED_NET_ERRORS="$("$RUNTIME" logs "$ISOLATED" 2>&1 | grep -a -c -E 'ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|fetch failed' || true)"
check "with --network none the log has no network errors" 0 "$ISOLATED_NET_ERRORS"
"$RUNTIME" stop -t 40 "$ISOLATED" >/dev/null 2>&1
check "with --network none the container also exits 0 on stop" 0 "$("$RUNTIME" inspect -f '{{.State.ExitCode}}' "$ISOLATED" 2>/dev/null)"

echo
echo "== container 3: what uid 1000 may write (root filesystem NOT read-only, so a denied write is a permission, not --read-only)"
# The code must be root-owned: a bug that gives an attacker code execution as uid 1000 must not be able to rewrite dist/,
# node_modules/ or Validator.groovy (the validator itself) for the life of the container. No JDK tools either.
"$RUNTIME" run -d --name "$WRITES" --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges "$IMAGE" sleep 120 >/dev/null || { fail "start the writability container"; echo "RESULT: FAIL"; exit 1; }
can_write() { "$RUNTIME" exec "$WRITES" sh -c "$1" >/dev/null 2>&1 && echo yes || echo no; }
check "uid 1000 cannot create files in /app/dist" no "$(can_write 'touch /app/dist/probe')"
check "uid 1000 cannot create files in /app/node_modules" no "$(can_write 'touch /app/node_modules/probe')"
check "uid 1000 cannot modify Validator.groovy" no "$(can_write 'echo x >> /app/src/groovy/Validator.groovy')"
check "uid 1000 cannot create files in /app/src/groovy" no "$(can_write 'touch /app/src/groovy/probe')"
check "uid 1000 cannot replace /app/package.json" no "$(can_write 'echo x >> /app/package.json')"
check "uid 1000 can write /app/storage" yes "$(can_write 'touch /app/storage/probe')"
check "uid 1000 can write /app/batches" yes "$(can_write 'touch /app/batches/probe')"
check "no javac, jshell, jar or jdb in the image (JRE only)" "" "$("$RUNTIME" exec "$WRITES" sh -c 'for t in javac jshell jar jdb jlink; do command -v "$t"; done')"
check "java itself is present (the validator needs it)" yes "$(can_write 'java -version')"
"$RUNTIME" rm -f -v "$WRITES" >/dev/null 2>&1

echo
if [ "$FAILURES" -eq 0 ]; then echo "RESULT: PASS ($CHECKS checks)"; exit 0; fi
echo "RESULT: FAIL ($FAILURES of $CHECKS checks failed)"
exit 1
