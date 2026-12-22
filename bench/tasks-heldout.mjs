import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runNodeChecks, runPyChecks } from './helpers.mjs'

// HELD-OUT GENERALIZATION SUITE ??NEVER expose to the Meta-Harness proposer workspace!
export const HELDOUT_TASKS = {
  H5: {
    name: 'H5_state_machine_protocol',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'proto'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'proto', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'proto', 'framer.py'),
        `class LengthPrefixedFramer:
    """Frames encoded as '<len>:<payload>\\n' where <len> is exact UTF-8 byte length of <payload>."""
    def __init__(self):
        self._buf = b""

    def encode(self, payload: bytes) -> bytes:
        return f"{len(payload)}:".encode("ascii") + payload + b"\\n"

    def feed(self, chunk: bytes) -> list[bytes]:
        # Bug: splits on newline naively, fails when payload contains \\n or chunks split mid-frame
        self._buf += chunk
        if b"\\n" not in self._buf:
            return []
        parts = self._buf.split(b"\\n")
        self._buf = parts[-1]
        out = []
        for p in parts[:-1]:
            if b":" in p:
                _, body = p.split(b":", 1)
                out.append(body)
        return out
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'proto', 'session.py'),
        `import json
from proto.framer import LengthPrefixedFramer

class ProtocolSession:
    """States: INIT -> OPEN -> HALF_CLOSE -> CLOSED."""
    def __init__(self):
        self.state = "INIT"
        self.framer = LengthPrefixedFramer()
        self.next_seq = 1
        self.delivered = []
        self.outbound = []

    def receive_bytes(self, chunk: bytes) -> list[bytes]:
        # Placeholder: must implement full state machine + OOO buffering + idempotent ACK + HALF_CLOSE
        raise NotImplementedError
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_proto.py'),
        `import unittest
from proto.framer import LengthPrefixedFramer

class TestProto(unittest.TestCase):
    def test_encode_basic(self):
        f = LengthPrefixedFramer()
        raw = f.encode(b"hello")
        self.assertEqual(f.feed(raw), [b"hello"])
`,
        'utf8',
      )
    },
    prompt: `Implement proto/framer.py and proto/session.py cleanly:
1. LengthPrefixedFramer.feed(chunk: bytes) -> list[bytes]:
   - Frame format is exact: b"<byte_len>:<payload>\\n" where <byte_len> is ASCII decimal length of <payload> bytes, followed by exactly <byte_len> bytes of payload (which MAY contain b"\\n" and b":"!), followed by a single trailing b"\\n".
   - Must handle arbitrary chunk boundaries (including 1-byte chunks) and multiple coalesced frames in one chunk.
   - Raise ValueError on malformed header or missing trailing b"\\n".
2. ProtocolSession.receive_bytes(chunk: bytes) -> list[bytes]:
   - Frames are JSON UTF-8 objects with "type":
     - {"type": "HELLO"}: valid in INIT -> transitions to OPEN, queues encoded {"type": "HELLO_ACK"} response.
     - {"type": "DATA", "seq": int, "body": str}: valid in OPEN and HALF_CLOSE.
       * Always queues encoded {"type": "ACK", "seq": seq} (even for duplicate seq <= delivered, idempotent!).
       * Deliver bodies in strict seq order starting at seq=1: if seq == next_seq, deliver it and drain any consecutive buffered out-of-order frames (seq+1, seq+2, ...). Ignore duplicates (seq < next_seq or already buffered) for delivery, still emitting ACK.
     - {"type": "FIN"}: valid in OPEN -> transitions to HALF_CLOSE, queues {"type": "FIN_ACK"}; if no buffered out-of-order gaps remain, may remain HALF_CLOSE until {"type": "CLOSE"} arrives.
     - {"type": "CLOSE"}: valid in HALF_CLOSE -> transitions to CLOSED, queues {"type": "CLOSED"}.
     - Any frame in CLOSED or invalid state transition queues {"type": "ERROR", "reason": "invalid_state"} without crashing.
   - Return the list of newly queued encoded response frames from this receive_bytes call (and also append them to self.outbound).
Write tests in tests/test_proto.py and verify with python3 -m unittest discover -s tests.`,
    verify(dir) {
      const script = `
import json, sys
sys.path.insert(0, ".")
from proto.framer import LengthPrefixedFramer
from proto.session import ProtocolSession

def decode_all(frames):
    f = LengthPrefixedFramer()
    out = []
    for raw in frames:
        for b in f.feed(raw):
            out.append(json.loads(b.decode("utf-8")))
    return out

checks = []
# 1. Framer handles embedded newlines + colons + 1-byte chunk splits + coalesced frames
fr = LengthPrefixedFramer()
p1 = b"line1\\nline2:val"
p2 = b"second\\nframe"
wire = fr.encode(p1) + fr.encode(p2)
got = []
for i in range(len(wire)):
    got.extend(fr.feed(wire[i:i+1]))
checks.append(got == [p1, p2])

# 2. Session HELLO -> OPEN, OOO delivery (seq 2 then seq 1)
s = ProtocolSession()
e = lambda obj: fr.encode(json.dumps(obj).encode("utf-8"))
r_hello = decode_all(s.receive_bytes(e({"type": "HELLO"})))
checks.append(s.state == "OPEN" and r_hello == [{"type": "HELLO_ACK"}])

r2 = decode_all(s.receive_bytes(e({"type": "DATA", "seq": 2, "body": "two"})))
r1 = decode_all(s.receive_bytes(e({"type": "DATA", "seq": 1, "body": "one"})))
checks.append(s.delivered == ["one", "two"] and r2 == [{"type": "ACK", "seq": 2}] and r1 == [{"type": "ACK", "seq": 1}])

# 3. Duplicate seq is idempotent (ACK sent, not re-delivered)
r_dup = decode_all(s.receive_bytes(e({"type": "DATA", "seq": 1, "body": "one-dup"})))
checks.append(s.delivered == ["one", "two"] and r_dup == [{"type": "ACK", "seq": 1}])

# 4. FIN -> HALF_CLOSE -> CLOSE -> CLOSED -> ERROR on further DATA
r_fin = decode_all(s.receive_bytes(e({"type": "FIN"})))
st_half = s.state
r_cls = decode_all(s.receive_bytes(e({"type": "CLOSE"})))
st_closed = s.state
r_err = decode_all(s.receive_bytes(e({"type": "DATA", "seq": 3, "body": "late"})))
checks.append(
    st_half == "HALF_CLOSE" and st_closed == "CLOSED"
    and r_fin == [{"type": "FIN_ACK"}] and r_cls == [{"type": "CLOSED"}]
    and len(r_err) == 1 and r_err[0].get("type") == "ERROR"
)

print("H5:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

  H6: {
    name: 'H6_dependency_graph_scheduler',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'dag'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'dag', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'dag', 'graph.py'),
        `class CycleError(Exception):
    def __init__(self, cycle: list[str]):
        self.cycle = cycle
        super().__init__(f"Cycle detected: {' -> '.join(cycle)}")

def topo_sort(deps: dict[str, list[str]]) -> list[str]:
    """deps maps node -> list of prerequisite nodes that must finish BEFORE node."""
    raise NotImplementedError
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'dag', 'runner.py'),
        `def run_dag(deps: dict[str, list[str]], tasks: dict, max_workers: int = 2, keep_going: bool = False) -> dict:
    """Execute DAG tasks with thread pool respecting dependencies."""
    raise NotImplementedError
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_dag.py'),
        `import unittest
from dag.graph import CycleError

class TestDag(unittest.TestCase):
    def test_error_class(self):
        e = CycleError(["a", "b", "a"])
        self.assertEqual(e.cycle, ["a", "b", "a"])
`,
        'utf8',
      )
    },
    prompt: `Implement dag/graph.py and dag/runner.py cleanly:
1. dag/graph.py:
   - topo_sort(deps: dict[str, list[str]]) -> list[str]:
     * deps maps node -> list of prerequisites (must run before node). Also include any prerequisite mentioned only in values.
     * Deterministic Kahn topological sort with lexicographic (min-heap) tie-breaking among ready nodes.
     * If a cycle exists, raise CycleError(cycle) where cycle is a list of nodes forming an actual cycle (e.g. ["a", "b", "a"], with cycle[0] == cycle[-1] and len(cycle) >= 2).
2. dag/runner.py:
   - run_dag(deps: dict[str, list[str]], tasks: dict[str, callable], max_workers: int = 2, keep_going: bool = False) -> dict:
     * Validate DAG first with topo_sort(deps) (raises CycleError on cycle).
     * Execute tasks concurrently using ThreadPoolExecutor(max_workers=max_workers), never starting a node until all its prerequisites succeeded, and never exceeding max_workers concurrent executions.
     * Return dict with keys:
       - "results": {node: return_value} for succeeded nodes
       - "failed": {node: str(exc)} for nodes that raised an exception
       - "skipped": sorted list of nodes skipped due to failed dependency (or fail-fast stop)
     * When keep_going=True: skip ONLY nodes that transitively depend on a failed node, and STILL run all independent branches to completion!
     * When keep_going=False: once any task fails, do not schedule new tasks; any unstarted tasks are placed in "skipped".
Write tests in tests/test_dag.py and verify with python3 -m unittest discover -s tests.`,
    verify(dir) {
      const script = `
import sys, threading, time
sys.path.insert(0, ".")
from dag.graph import CycleError, topo_sort
from dag.runner import run_dag

checks = []

# 1. Deterministic lexicographic Kahn topo sort
order = topo_sort({"c": ["a"], "b": ["a"], "d": ["b", "c"], "a": []})
checks.append(order == ["a", "b", "c", "d"])

# 2. Exact cycle detection with CycleError.cycle
got_cycle = None
try:
    topo_sort({"a": ["c"], "b": ["a"], "c": ["b"], "x": []})
except CycleError as e:
    got_cycle = e.cycle
checks.append(
    isinstance(got_cycle, list) and len(got_cycle) >= 4
    and got_cycle[0] == got_cycle[-1]
    and set(got_cycle).issubset({"a", "b", "c"})
)

# 3. Parallel execution respects dependencies & max_workers=2
lock = threading.Lock()
state = {"cur": 0, "peak": 0}
done_order = []
def mk(name, dt=0.02):
    def fn():
        with lock:
            state["cur"] += 1
            state["peak"] = max(state["peak"], state["cur"])
        time.sleep(dt)
        with lock:
            state["cur"] -= 1
            done_order.append(name)
        return name.upper()
    return fn

deps3 = {"a": [], "b": [], "c": [], "d": ["a", "b"], "e": ["c", "d"]}
r3 = run_dag(deps3, {k: mk(k) for k in deps3}, max_workers=2)
checks.append(
    r3["failed"] == {} and r3["skipped"] == []
    and state["peak"] <= 2 and done_order.index("d") > done_order.index("a")
    and done_order.index("d") > done_order.index("b")
    and done_order.index("e") > done_order.index("d")
)

# 4. keep_going=True skips ONLY transitive dependents of failed node, completes independent branch
def fail_fn():
    raise RuntimeError("kaboom")
deps4 = {"a": [], "b": ["a"], "c": ["b"], "x": [], "y": ["x"]}
tasks4 = {"a": fail_fn, "b": mk("b", 0.005), "c": mk("c", 0.005), "x": mk("x", 0.01), "y": mk("y", 0.01)}
r4 = run_dag(deps4, tasks4, max_workers=2, keep_going=True)
checks.append(
    "a" in r4["failed"]
    and sorted(r4["skipped"]) == ["b", "c"]
    and r4["results"].get("x") == "X" and r4["results"].get("y") == "Y"
)

# 5. keep_going=False stops scheduling unstarted tasks after failure
deps5 = {"a": [], "b": ["a"], "c": ["b"]}
tasks5 = {"a": fail_fn, "b": mk("b", 0.005), "c": mk("c", 0.005)}
r5 = run_dag(deps5, tasks5, max_workers=1, keep_going=False)
checks.append("a" in r5["failed"] and sorted(r5["skipped"]) == ["b", "c"] and r5["results"] == {})

print("H6:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },
  H9: {
    name: 'H9_node_cache_lru_ttl',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'test'), { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'cache-kata', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'cache.mjs'),
        `// Starter stub ??implement AsyncLRUCache
export class AsyncLRUCache {
  constructor(opts = {}) {
    this.maxSize = opts.maxSize ?? 100
    this.defaultTtlMs = opts.defaultTtlMs ?? 0
    this.now = opts.now ?? (() => Date.now())
  }
}
`,
        'utf8',
      )
    },
    prompt: `Implement AsyncLRUCache in src/cache.mjs (Node.js ESM) with injectable clock opts.now (default Date.now):
1. Constructor accepts { maxSize, defaultTtlMs, now } (maxSize >= 1; ttlMs = 0 means no expiration).
2. set(key, value, ttlMs?) and get(key):
   - Maintain true LRU order: both get (on live hit) and set refresh recency; evict least-recently-used key when inserting beyond maxSize.
   - Expired entries must behave as misses, be lazily purged on get, and increment stats().expirations.
   - Evictions due to capacity increment stats().evictions.
3. getOrLoad(key, loaderFn, ttlMs?):
   - Single-flight stampede protection: if multiple concurrent callers request the same missing/expired key while loaderFn is in-flight, call loaderFn ONLY ONCE and share the resolved value (or rejection) across all waiters.
   - If loaderFn rejects, do NOT cache the failure and clean up the in-flight entry so subsequent calls retry.
4. stats() returns { hits, misses, evictions, expirations, size } where size counts only non-expired entries.
5. Add unit tests in test/cache.test.mjs and verify npm test passes.`,
    verify(dir) {
      const script = `
import { AsyncLRUCache } from './src/cache.mjs'

const checks = []
let t = 1000
const clock = () => t

const c1 = new AsyncLRUCache({ maxSize: 2, now: clock })
c1.set('a', 1)
c1.set('b', 2)
const hitA = c1.get('a')
c1.set('c', 3)
checks.push(hitA === 1 && c1.get('b') === undefined && c1.get('a') === 1 && c1.get('c') === 3 && c1.stats().evictions === 1)

const c2 = new AsyncLRUCache({ maxSize: 5, defaultTtlMs: 100, now: clock })
c2.set('k1', 'v1')
c2.set('k2', 'v2', 300)
t += 150
checks.push(c2.get('k1') === undefined && c2.get('k2') === 'v2' && c2.stats().expirations >= 1 && c2.stats().size === 1)

const c3 = new AsyncLRUCache({ maxSize: 5, now: clock })
let loads = 0
const loader = async () => {
  loads += 1
  await new Promise((r) => setTimeout(r, 30))
  return 'loaded-' + loads
}
const vals = await Promise.all([c3.getOrLoad('hot', loader), c3.getOrLoad('hot', loader), c3.getOrLoad('hot', loader)])
checks.push(loads === 1 && vals.every((v) => v === 'loaded-1') && c3.get('hot') === 'loaded-1')

const c4 = new AsyncLRUCache({ maxSize: 5, now: clock })
let attempt = 0
const flaky = async () => {
  attempt += 1
  if (attempt === 1) throw new Error('transient')
  return 'ok'
}
let errCaught = false
try { await c4.getOrLoad('f', flaky) } catch { errCaught = true }
const retryVal = await c4.getOrLoad('f', flaky)
checks.push(errCaught && retryVal === 'ok' && attempt === 2)

const c5 = new AsyncLRUCache({ maxSize: 3, defaultTtlMs: 50, now: clock })
c5.set('x', 10)
c5.set('y', 20)
c5.get('x')
c5.get('missing')
t += 60
const st = c5.stats()
checks.push(st.hits === 1 && st.misses === 1 && st.size === 0)

console.log('H9:', JSON.stringify(checks))
console.log(checks.filter(Boolean).length, checks.length)
`
      return runNodeChecks(dir, script, 5)
    },
  },
  H10: {
    name: 'H10_csv_reconciler_cli',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'reconcile'), { recursive: true })
      writeFileSync(join(dir, 'reconcile', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'reconcile', 'engine.py'),
        `# TODO: implement reconcile_csv(left_path: str, right_path: str) -> dict
def reconcile_csv(left_path: str, right_path: str) -> dict:
    raise NotImplementedError
`,
        'utf8',
      )
    },
    prompt: `Implement a deterministic financial CSV reconciler in reconcile/engine.py and CLI reconcile/cli.py:
1. Both CSV files have headers: tx_id,timestamp,currency,amount.
   - amount must be parsed using Decimal (exact arithmetic, no float drift) and quantized to 2 decimal places (ROUND_HALF_UP).
   - timestamp may use Z or +HH:MM/-HH:MM offsets; normalize to UTC ISO-8601 (YYYY-MM-DDTHH:MM:SSZ) before comparison.
   - Duplicate tx_id rows within the SAME file: sum their amount (same currency; if conflicting currencies for same tx_id inside a file, record in errors) and keep the latest UTC timestamp.
   - Ignore blank lines or whitespace around fields.
2. reconcile_csv(left_path: str, right_path: str) -> dict returns:
   - matched: sorted list of tx_id where currency, quantized amount, and UTC timestamp all match.
   - mismatched: sorted list of {"tx_id", "left", "right"} where tx_id exists in both sides (without errors) but currency, amount, or UTC timestamp differs (left/right each have {"timestamp", "currency", "amount"} with amount as string like "12.30").
   - only_left: sorted list of tx_id only on left.
   - only_right: sorted list of tx_id only on right.
   - errors: sorted list of tx_id with malformed amount/timestamp or conflicting duplicate currency.
   - net_diff_by_currency: dict mapping currency -> string quantized (right_total - left_total) over valid non-error records on each side.
3. python3 -m reconcile.cli <left.csv> <right.csv> must output valid JSON of reconcile_csv to stdout.
4. Add unit tests and verify everything passes.`,
    verify(dir) {
      const script = `
import json, os, subprocess, sys, tempfile
from reconcile.engine import reconcile_csv

checks = []
with tempfile.TemporaryDirectory() as td:
    left = os.path.join(td, "left.csv")
    right = os.path.join(td, "right.csv")
    open(left, "w", encoding="utf-8").write(
        "tx_id,timestamp,currency,amount\\n"
        "tx1,2026-05-01T09:00:00+09:00,USD,0.10\\n"
        "tx1,2026-05-01T09:05:00+09:00,USD,0.20\\n"
        "tx2,2026-05-01T01:00:00Z,EUR,10.005\\n"
        "tx3,2026-05-01T02:00:00Z,USD,5.00\\n"
        "tx_bad,2026-05-01T02:00:00Z,USD,not_a_num\\n"
        "tx_cur,2026-05-01T02:00:00Z,USD,1.00\\n"
        "tx_cur,2026-05-01T02:01:00Z,EUR,2.00\\n"
    )
    open(right, "w", encoding="utf-8").write(
        "tx_id,timestamp,currency,amount\\n"
        "tx1,2026-05-01T00:05:00Z,USD,0.30\\n"
        "tx2,2026-05-01T01:00:00Z,EUR,10.00\\n"
        "tx4,2026-05-01T03:00:00Z,USD,7.50\\n"
    )
    res = reconcile_csv(left, right)
    checks.append(res.get("matched") == ["tx1"])
    mm = res.get("mismatched") or []
    checks.append(
        len(mm) == 1 and mm[0].get("tx_id") == "tx2"
        and mm[0].get("left", {}).get("amount") == "10.01"
        and mm[0].get("right", {}).get("amount") == "10.00"
    )
    checks.append(res.get("only_left") == ["tx3"] and res.get("only_right") == ["tx4"])
    checks.append(res.get("errors") == ["tx_bad", "tx_cur"])
    proc = subprocess.run([sys.executable, "-m", "reconcile.cli", left, right], capture_output=True, text=True, check=True)
    cli_res = json.loads(proc.stdout)
    nd = res.get("net_diff_by_currency") or {}
    checks.append(nd.get("USD") == "2.50" and nd.get("EUR") == "-0.01" and cli_res == res)

print("H10:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

}
