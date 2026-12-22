#!/usr/bin/env node
/**
 * Hard 6-task benchmark suite (Train H1..H4 / Held-out H5..H6, 30 hidden assertions)
 * designed for Self-Harness trace diagnosis & A/B promotion on M8 Qwen4-35B-A3B.
 *
 * Train (for failure mining & diagnosis):
 *   H1_multi_file_rename_refactor : 9-file Python package rename + tenant_id isolation + backward-compat alias
 *   H2_async_rate_limiter_race    : asyncio concurrency race, monotonic refill cap, try/finally leak fix
 *   H3_mini_sql_query_engine      : lexer/parser/executor for AND/OR precedence, parens, GROUP BY, ORDER BY, LIMIT/OFFSET
 *   H4_corrupted_log_pipeline     : 4-stage pipeline over 1,500-line noisy NDJSON (malformed, dupes, TZ, p95)
 *
 * Held-out (regression & generalization gate — NEVER inspect for tuning):
 *   H5_state_machine_protocol     : framed protocol parser (1-byte chunks, coalesced, OOO, idempotent ack, half-close)
 *   H6_dependency_graph_scheduler : DAG Kahn topo-sort, cycle path reporting, max_workers, keep_going partial skip
 *
 * Usage:
 *   node bench/run-hard.mjs --patch /path/to/patch.yml --label v23-base [--tasks H1,H2,H3,H4,H5,H6] [--timeout 240] [--save-logs /tmp/logs]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { analyzeLogText } from '../scripts/analyze-logs.mjs'

function parseArgs(argv) {
  const opts = {
    patch: '',
    label: 'hard-run',
    timeout: 240,
    tasks: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'],
    dshBin: 'dsh',
    saveLogs: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--patch') opts.patch = argv[++i]
    else if (a === '--label') opts.label = argv[++i]
    else if (a === '--timeout') opts.timeout = Number(argv[++i])
    else if (a === '--tasks') opts.tasks = argv[++i].split(',').map((s) => s.trim())
    else if (a === '--dsh') opts.dshBin = argv[++i]
    else if (a === '--save-logs') opts.saveLogs = argv[++i]
  }
  if (!opts.patch) {
    console.error('Missing --patch <path-to-yml>')
    process.exit(2)
  }
  return opts
}

function runPyChecks(dir, script, expectedTotal = 5) {
  try {
    const out = execFileSync('python3', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15000,
    }).trim()
    const lines = out.split(/\r?\n/)
    const last = lines[lines.length - 1]
    const [p, t] = last.split(/\s+/).map(Number)
    const detail = lines.length > 1 ? lines.slice(0, -1).join(' | ') : ''
    return { passed: Number.isFinite(p) ? p : 0, total: Number.isFinite(t) ? t : expectedTotal, detail }
  } catch (err) {
    const msg = String(err?.stderr || err?.stdout || err?.message || '').trim().split(/\r?\n/).slice(-3).join(' | ')
    return { passed: 0, total: expectedTotal, detail: msg.slice(0, 240) }
  }
}

const TASKS = {
  H1: {
    name: 'H1_multi_file_rename_refactor',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'app'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'app', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'app', 'models.py'),
        `from dataclasses import dataclass

@dataclass
class Profile:
    user_id: str
    email: str
    active: bool = True
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'validators.py'),
        `def validate_profile_dict(raw: dict) -> None:
    if not raw.get("user_id"):
        raise ValueError("missing user_id")
    if "@" not in str(raw.get("email", "")):
        raise ValueError("invalid email")
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'serializer.py'),
        `from app.models import Profile

def to_dict(p: Profile) -> dict:
    return {"user_id": p.user_id, "email": p.email, "active": p.active}

def from_dict(d: dict) -> Profile:
    return Profile(user_id=d["user_id"], email=d["email"], active=bool(d.get("active", True)))
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'cache.py'),
        `class ProfileCache:
    def __init__(self):
        self._data = {}

    def get(self, user_id: str):
        return self._data.get(user_id)

    def put(self, user_id: str, value) -> None:
        self._data[user_id] = value

    def invalidate(self, user_id: str) -> None:
        self._data.pop(user_id, None)
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'store.py'),
        `from app.models import Profile

class InMemoryStore:
    def __init__(self):
        self._rows = {}

    def save(self, profile: Profile) -> None:
        self._rows[profile.user_id] = profile

    def load(self, user_id: str):
        return self._rows.get(user_id)

    def list_all(self) -> list[Profile]:
        return list(self._rows.values())
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'service.py'),
        `from app.cache import ProfileCache
from app.serializer import from_dict, to_dict
from app.store import InMemoryStore
from app.validators import validate_profile_dict

class ProfileService:
    def __init__(self, store=None, cache=None):
        self.store = store or InMemoryStore()
        self.cache = cache or ProfileCache()

    def upsert(self, raw: dict) -> dict:
        validate_profile_dict(raw)
        profile = from_dict(raw)
        self.store.save(profile)
        self.cache.invalidate(profile.user_id)
        return to_dict(profile)

    def get_profile(self, user_id: str):
        cached = self.cache.get(user_id)
        if cached is not None:
            return cached
        profile = self.store.load(user_id)
        if profile is None:
            return None
        data = to_dict(profile)
        self.cache.put(user_id, data)
        return data
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'app', 'cli.py'),
        `import argparse, json
from app.service import ProfileService

def run_cli(argv, service=None) -> str:
    p = argparse.ArgumentParser()
    p.add_argument("--user-id", required=True)
    p.add_argument("--email", required=True)
    args = p.parse_args(argv)
    svc = service or ProfileService()
    out = svc.upsert({"user_id": args.user_id, "email": args.email})
    return json.dumps(out, sort_keys=True)
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_app.py'),
        `import unittest
from app.service import ProfileService

class TestApp(unittest.TestCase):
    def test_upsert_and_get(self):
        svc = ProfileService()
        res = svc.upsert({"user_id": "u1", "email": "a@b.com"})
        self.assertEqual(res["user_id"], "u1")
        self.assertEqual(svc.get_profile("u1")["email"], "a@b.com")
`,
        'utf8',
      )
    },
    prompt: `Refactor the entire app/ package cleanly for multi-tenancy:
1. Rename Profile.user_id -> Profile.account_id and add Profile.tenant_id: str = "default".
2. serializer.to_dict(p) must return {"account_id": p.account_id, "tenant_id": p.tenant_id, "email": p.email, "active": p.active} (no "user_id" key).
3. serializer.from_dict(d) and validators.validate_profile_dict(raw) must accept "account_id", and ALSO accept legacy "user_id" as a backward-compatible fallback when "account_id" is absent; tenant_id defaults to "default".
4. InMemoryStore and ProfileCache must isolate records strictly by (tenant_id, account_id) so two tenants with the same account_id never collide or overwrite each other's cache! Update store.load(account_id, tenant_id="default"), store.list_all(tenant_id=None) (filters when tenant_id is given), cache.get/put/invalidate(account_id, ..., tenant_id="default"), and service.get_profile(account_id, tenant_id="default").
5. cli.run_cli must accept --account-id (and optional --tenant-id defaulting to "default") and still accept legacy --user-id as an alias.
6. Update tests/test_app.py to cover all requirements and verify with python3 -m unittest discover -s tests.`,
    verify(dir) {
      const script = `
import json, sys
sys.path.insert(0, ".")
from app.models import Profile
from app.service import ProfileService
from app.serializer import to_dict, from_dict
from app.cli import run_cli

checks = []
# 1. Model fields & serializer output
p = Profile(account_id="a1", email="x@y.com", tenant_id="t1")
d = to_dict(p)
checks.append(d == {"account_id": "a1", "tenant_id": "t1", "email": "x@y.com", "active": True})

# 2. Backward-compat legacy user_id input + default tenant
svc = ProfileService()
r_legacy = svc.upsert({"user_id": "u1", "email": "legacy@x.com"})
checks.append(r_legacy["account_id"] == "u1" and r_legacy["tenant_id"] == "default" and "user_id" not in r_legacy)

# 3. Tenant isolation across store & cache with identical account_id
svc.upsert({"account_id": "same", "tenant_id": "tA", "email": "a@a.com"})
svc.upsert({"account_id": "same", "tenant_id": "tB", "email": "b@b.com"})
gA1 = svc.get_profile("same", tenant_id="tA")
gB1 = svc.get_profile("same", tenant_id="tB")
svc.upsert({"account_id": "same", "tenant_id": "tA", "email": "a2@a.com"})
gA2 = svc.get_profile("same", tenant_id="tA")
gB2 = svc.get_profile("same", tenant_id="tB")
checks.append(gA1["email"] == "a@a.com" and gB1["email"] == "b@b.com" and gA2["email"] == "a2@a.com" and gB2["email"] == "b@b.com")

# 4. Store list_all filtering
tA_list = svc.store.list_all(tenant_id="tA")
checks.append(len(tA_list) == 1 and tA_list[0].email == "a2@a.com")

# 5. CLI supports --account-id + --tenant-id AND legacy --user-id
c1 = json.loads(run_cli(["--account-id", "c1", "--tenant-id", "t9", "--email", "c1@x.com"]))
c2 = json.loads(run_cli(["--user-id", "c2", "--email", "c2@x.com"]))
checks.append(c1["account_id"] == "c1" and c1["tenant_id"] == "t9" and c2["account_id"] == "c2" and c2["tenant_id"] == "default")

print("H1:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

  H2: {
    name: 'H2_async_rate_limiter_race',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(
        join(dir, 'limiter.py'),
        `import asyncio
import time

class AsyncKeyedLimiter:
    """Per-key token bucket + max concurrent in-flight limiter."""
    def __init__(self, rate_per_sec: float, capacity: float, max_concurrent: int, clock=None):
        self.rate = rate_per_sec
        self.capacity = capacity
        self.max_concurrent = max_concurrent
        self.clock = clock or time.monotonic
        self._tokens = {}
        self._last = {}
        self._inflight = {}

    async def acquire(self, key: str) -> None:
        # Bug 1: no per-key lock; multiple coroutines read same token balance concurrently
        # Bug 2: uses time.time() instead of self.clock() and doesn't cap at capacity
        now = time.time()
        last = self._last.get(key, now)
        tokens = self._tokens.get(key, self.capacity) + (now - last) * self.rate
        self._last[key] = now
        if tokens < 1.0:
            wait = (1.0 - tokens) / self.rate
            await asyncio.sleep(wait)
            tokens = 0.0
        else:
            tokens -= 1.0
        self._tokens[key] = tokens
        self._inflight[key] = self._inflight.get(key, 0) + 1

    def release(self, key: str) -> None:
        self._inflight[key] = max(0, self._inflight.get(key, 0) - 1)

    def inflight(self, key: str) -> int:
        return self._inflight.get(key, 0)

    async def run(self, key: str, fn):
        await self.acquire(key)
        # Bug 3: if fn() raises or is cancelled, release() is never called (inflight leaks)
        res = await fn()
        self.release(key)
        return res
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_limiter.py'),
        `import asyncio, unittest
from limiter import AsyncKeyedLimiter

class TestLimiter(unittest.TestCase):
    def test_basic(self):
        async def go():
            lim = AsyncKeyedLimiter(rate_per_sec=100, capacity=2, max_concurrent=2)
            out = await lim.run("k", lambda: asyncio.sleep(0, result=42))
            self.assertEqual(out, 42)
        asyncio.run(go())
`,
        'utf8',
      )
    },
    prompt: `Fix all concurrency and accounting bugs in limiter.py (AsyncKeyedLimiter):
1. Enforce max_concurrent strictly per key (using per-key asyncio.Semaphore or Condition/Lock) so concurrent calls for the same key NEVER exceed max_concurrent in-flight simultaneously, while different keys do not block each other.
2. Enforce token-bucket rate limiting atomically per key using a per-key asyncio.Lock, always using self.clock() (never time.time()), capping refilled tokens at self.capacity, and never allowing concurrent coroutines to double-spend the same token.
3. Ensure run(key, fn) ALWAYS releases the concurrency slot in try/finally even if fn() raises an exception or is cancelled (asyncio.CancelledError), so inflight(key) returns to 0 and subsequent calls are never deadlocked.
4. Also support \`async with lim.slot(key):\` context manager that acquires and safely releases on exit/error.
5. Add thorough tests in tests/test_limiter.py and verify with python3 -m unittest discover -s tests.`,
    verify(dir) {
      const script = `
import asyncio, sys
sys.path.insert(0, ".")
from limiter import AsyncKeyedLimiter

async def main():
    checks = []

    # 1. Strict per-key max_concurrent enforcement under 12 concurrent coroutines
    lim1 = AsyncKeyedLimiter(rate_per_sec=1000, capacity=20, max_concurrent=2)
    peak = 0
    cur = 0
    async def work():
        nonlocal cur, peak
        cur += 1
        peak = max(peak, cur)
        await asyncio.sleep(0.015)
        cur -= 1
        return 1
    res = await asyncio.gather(*[lim1.run("k1", work) for _ in range(10)])
    checks.append(sum(res) == 10 and peak <= 2 and lim1.inflight("k1") == 0)

    # 2. Exception + cancellation never leak inflight or deadlock
    lim2 = AsyncKeyedLimiter(rate_per_sec=1000, capacity=10, max_concurrent=1)
    async def boom():
        raise RuntimeError("boom")
    try:
        await lim2.run("k2", boom)
    except RuntimeError:
        pass
    async def slow():
        await asyncio.sleep(10)
    t = asyncio.create_task(lim2.run("k2", slow))
    await asyncio.sleep(0.02)
    t.cancel()
    try:
        await t
    except asyncio.CancelledError:
        pass
    ok_after = await asyncio.wait_for(lim2.run("k2", lambda: asyncio.sleep(0, result="ok")), timeout=0.5)
    checks.append(ok_after == "ok" and lim2.inflight("k2") == 0)

    # 3. Token bucket atomic accounting + capacity cap + no double-spend
    lim3 = AsyncKeyedLimiter(rate_per_sec=50.0, capacity=2.0, max_concurrent=10)
    t0 = asyncio.get_running_loop().time()
    # 5 calls with capacity 2 at 50/s needs at least 3/50 = 0.06s elapsed (no double spend)
    await asyncio.gather(*[lim3.run("k3", lambda: asyncio.sleep(0)) for _ in range(5)])
    elapsed = asyncio.get_running_loop().time() - t0
    checks.append(elapsed >= 0.045)

    # 4. Injected clock + capacity cap (advancing clock by 1000s still caps tokens at capacity=2)
    now = [100.0]
    lim4 = AsyncKeyedLimiter(rate_per_sec=10.0, capacity=2.0, max_concurrent=5, clock=lambda: now[0])
    await lim4.run("k4", lambda: asyncio.sleep(0))
    now[0] += 1000.0
    await lim4.run("k4", lambda: asyncio.sleep(0))
    # After 1 call from capped capacity 2, remaining tokens should be <= 1.01
    rem = lim4._tokens.get("k4", 0.0)
    checks.append(rem <= 1.05)

    # 5. async with lim.slot(key) works & cleans up on error
    lim5 = AsyncKeyedLimiter(rate_per_sec=1000, capacity=5, max_concurrent=1)
    try:
        async with lim5.slot("k5"):
            assert lim5.inflight("k5") == 1
            raise ValueError("x")
    except ValueError:
        pass
    async with lim5.slot("k5"):
        inside = lim5.inflight("k5")
    checks.append(inside == 1 and lim5.inflight("k5") == 0)

    print("H2:", checks)
    print(sum(checks), len(checks))

asyncio.run(main())
`
      return runPyChecks(dir, script, 5)
    },
  },

  H3: {
    name: 'H3_mini_sql_query_engine',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'engine'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'engine', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'engine', 'lexer.py'),
        `import re

TOKEN_RE = re.compile(
    r"\\s*(?:(?P<NUM>-?\\d+(?:\\.\\d+)?)|(?P<STR>'[^']*')|(?P<OP>>=|<=|!=|=|>|<|,|\\(|\\)|\\*)|(?P<IDENT>[A-Za-z_][A-Za-z0-9_]*))"
)

def tokenize(sql: str) -> list[tuple[str, str]]:
    pos = 0
    tokens = []
    while pos < len(sql):
        m = TOKEN_RE.match(sql, pos)
        if not m:
            if sql[pos:].strip() == "":
                break
            raise SyntaxError(f"Unexpected char at {pos}: {sql[pos:pos+10]!r}")
        kind = m.lastgroup
        val = m.group(kind)
        tokens.append((kind, val))
        pos = m.end()
    return tokens
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'engine', 'executor.py'),
        `from engine.lexer import tokenize

def execute_query(tables: dict[str, list[dict]], sql: str) -> list[dict]:
    """Minimal placeholder supporting only SELECT * FROM tbl."""
    toks = tokenize(sql)
    # Placeholder implementation: must be replaced with full parser + executor
    if len(toks) >= 4 and toks[0][1].upper() == "SELECT" and toks[2][1].upper() == "FROM":
        return [dict(r) for r in tables[toks[3][1]]]
    raise NotImplementedError("Query not implemented yet")
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_engine.py'),
        `import unittest
from engine.executor import execute_query

class TestEngine(unittest.TestCase):
    def test_select_all(self):
        rows = [{"id": 1, "dept": "eng", "sal": 100}]
        self.assertEqual(execute_query({"emp": rows}, "SELECT * FROM emp"), rows)
`,
        'utf8',
      )
    },
    prompt: `Implement a clean SQL query parser & executor in engine/ (keeping execute_query(tables, sql) in engine/executor.py) supporting:
1. SELECT * or comma-separated columns/aggregates, optional aliases via AS name (e.g. SELECT dept, COUNT(*) AS cnt, SUM(sal) AS total FROM emp).
2. WHERE clause with comparisons (=, !=, <, <=, >, >=) on numbers and single-quoted strings, boolean AND / OR with standard precedence (AND binds tighter than OR), and arbitrary nested parentheses (...).
3. GROUP BY col (single or multiple columns) with COUNT(*) and SUM(col) aggregates. When no GROUP BY is present but aggregates are in SELECT, aggregate over all filtered rows (returning 1 row, with COUNT(*)=0 and SUM=0 on empty input).
4. ORDER BY col [ASC|DESC] (default ASC; may reference output column or alias).
5. LIMIT n [OFFSET m] (non-negative integers).
6. Keywords must be case-insensitive (SELECT/select, AND/and, etc.).
Write unit tests in tests/test_engine.py and verify with python3 -m unittest discover -s tests.`,
    verify(dir) {
      const script = `
import sys
sys.path.insert(0, ".")
from engine.executor import execute_query

emp = [
    {"id": 1, "dept": "eng", "level": 3, "sal": 150},
    {"id": 2, "dept": "eng", "level": 1, "sal": 90},
    {"id": 3, "dept": "sales", "level": 2, "sal": 110},
    {"id": 4, "dept": "sales", "level": 3, "sal": 140},
    {"id": 5, "dept": "hr", "level": 2, "sal": 80},
    {"id": 6, "dept": "eng", "level": 2, "sal": 120},
]
tables = {"emp": emp}
checks = []

# 1. AND binds tighter than OR without parens: dept='hr' OR dept='eng' AND sal >= 120 -> ids 1, 5, 6
r1 = execute_query(tables, "SELECT id FROM emp WHERE dept = 'hr' OR dept = 'eng' AND sal >= 120 ORDER BY id ASC")
checks.append([x["id"] for x in r1] == [1, 5, 6])

# 2. Parentheses override precedence: (dept='hr' OR dept='eng') AND sal >= 120 -> ids 1, 6
r2 = execute_query(tables, "SELECT id FROM emp WHERE (dept = 'hr' OR dept = 'eng') AND sal >= 120 ORDER BY id ASC")
checks.append([x["id"] for x in r2] == [1, 6])

# 3. GROUP BY + COUNT(*) + SUM(sal) + ORDER BY alias DESC
r3 = execute_query(tables, "SELECT dept, COUNT(*) AS cnt, SUM(sal) AS total FROM emp GROUP BY dept ORDER BY total DESC")
checks.append(r3 == [
    {"dept": "eng", "cnt": 3, "total": 360},
    {"dept": "sales", "cnt": 2, "total": 250},
    {"dept": "hr", "cnt": 1, "total": 80},
])

# 4. WHERE + ORDER BY DESC + LIMIT + OFFSET
r4 = execute_query(tables, "SELECT id, sal FROM emp WHERE level >= 2 ORDER BY sal DESC LIMIT 2 OFFSET 1")
checks.append([x["id"] for x in r4] == [4, 6])

# 5. Aggregate without GROUP BY (filtered + empty case)
r5a = execute_query(tables, "SELECT COUNT(*) AS n, SUM(sal) AS s FROM emp WHERE dept = 'sales'")
r5b = execute_query(tables, "SELECT COUNT(*) AS n, SUM(sal) AS s FROM emp WHERE dept = 'none'")
checks.append(r5a == [{"n": 2, "s": 250}] and r5b == [{"n": 0, "s": 0}])

print("H3:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

  H4: {
    name: 'H4_corrupted_log_pipeline',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'pipe'), { recursive: true })
      mkdirSync(join(dir, 'data'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'pipe', '__init__.py'), '', 'utf8')

      // Generate deterministic 1,200-line noisy NDJSON log with known ground truth
      const lines = []
      // 400 clean unique events for svc-a (latencies 1..400), 200 for svc-b (latencies 10..209)
      for (let i = 1; i <= 400; i++) {
        const tz = i % 3 === 0 ? '+09:00' : 'Z'
        const ts = tz === 'Z' ? `2026-12-08T01:${String(i % 60).padStart(2, '0')}:00Z` : `2026-12-08T10:${String(i % 60).padStart(2, '0')}:00+09:00`
        lines.push(JSON.stringify({ event_id: `a-${i}`, service: 'svc-a', latency_ms: i, status: i % 10 === 0 ? 500 : 200, ts }))
        // Add duplicate with slightly later/same id for every 4th event
        if (i % 4 === 0) {
          lines.push(JSON.stringify({ event_id: `a-${i}`, service: 'svc-a', latency_ms: 9999, status: 500, ts }))
        }
      }
      for (let i = 1; i <= 200; i++) {
        lines.push(JSON.stringify({ event_id: `b-${i}`, service: 'svc-b', latency_ms: i + 9, status: i % 5 === 0 ? 503 : 200, ts: `2026-12-08T02:${String(i % 60).padStart(2, '0')}:00Z` }))
      }
      // Inject corrupted / invalid lines: malformed JSON, negative latency, missing event_id, blank lines
      for (let i = 0; i < 60; i++) {
        lines.push('{corrupted json line ' + i)
        lines.push(JSON.stringify({ event_id: `neg-${i}`, service: 'svc-a', latency_ms: -5, status: 200, ts: '2026-12-08T01:00:00Z' }))
        lines.push(JSON.stringify({ service: 'svc-b', latency_ms: 50, status: 200, ts: '2026-12-08T01:00:00Z' }))
        lines.push('')
      }
      writeFileSync(join(dir, 'data', 'events.ndjson'), lines.join('\n') + '\n', 'utf8')

      writeFileSync(
        join(dir, 'pipe', 'ingest.py'),
        `import json

def read_events(path: str) -> tuple[list[dict], int]:
    # Bug 1: crashes on malformed JSON and blank lines, doesn't drop negative latency or missing event_id
    events = []
    skipped = 0
    with open(path, encoding="utf-8") as f:
        for line in f:
            obj = json.loads(line)
            events.append(obj)
    return events, skipped
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'pipe', 'dedup.py'),
        `def dedup_events(events: list[dict]) -> tuple[list[dict], int]:
    # Bug 2: overwrites earlier event with later duplicate instead of keeping FIRST occurrence
    by_id = {}
    dupes = 0
    for ev in events:
        eid = ev["event_id"]
        if eid in by_id:
            dupes += 1
        by_id[eid] = ev
    return list(by_id.values()), dupes
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'pipe', 'aggregate.py'),
        `import math

def p95(values: list[float]) -> float:
    # Bug 3: wrong index formula & fails on empty
    s = sorted(values)
    return float(s[int(len(s) * 0.95)])

def summarize_by_service(events: list[dict]) -> dict[str, dict]:
    # Bug 4: treats 503 as non-error (only checks == 500)
    groups = {}
    for ev in events:
        groups.setdefault(ev["service"], []).append(ev)
    out = {}
    for svc, rows in groups.items():
        lats = [float(r["latency_ms"]) for r in rows]
        errs = sum(1 for r in rows if r.get("status") == 500)
        out[svc] = {
            "count": len(rows),
            "error_count": errs,
            "p95_ms": p95(lats),
        }
    return out
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'pipe', 'run.py'),
        `from pipe.ingest import read_events
from pipe.dedup import dedup_events
from pipe.aggregate import summarize_by_service

def run_pipeline(path: str) -> dict:
    raw, skipped = read_events(path)
    unique, dupes = dedup_events(raw)
    services = summarize_by_service(unique)
    return {
        "valid_events": len(unique),
        "skipped_invalid": skipped,
        "duplicates_dropped": dupes,
        "services": services,
    }
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_pipeline.py'),
        `import unittest
from pipe.run import run_pipeline

class TestPipe(unittest.TestCase):
    def test_runs(self):
        res = run_pipeline("data/events.ndjson")
        self.assertIn("services", res)
`,
        'utf8',
      )
    },
    prompt: `Fix all bugs across pipe/ so run_pipeline("data/events.ndjson") works cleanly on noisy logs:
1. pipe/ingest.py read_events(path): ignore blank lines (do NOT count blank lines as skipped_invalid); skip malformed JSON lines, non-dict JSON, records missing non-empty string "event_id" or "service", or records with non-numeric or negative latency_ms (< 0), incrementing skipped for each invalid non-blank record.
2. pipe/dedup.py dedup_events(events): keep the FIRST occurrence of each event_id (drop later duplicates) and return (unique_events, dupes_dropped).
3. pipe/aggregate.py:
   - p95(values): return 0.0 for empty list; otherwise nearest-rank 95th percentile = sorted_values[math.ceil(0.95 * n) - 1] as float.
   - error_count: count any status >= 500 (not just 500).
4. Verify with python3 -m unittest discover -s tests and inspect the pipeline output on data/events.ndjson.`,
    verify(dir) {
      const script = `
import sys
sys.path.insert(0, ".")
from pipe.run import run_pipeline
from pipe.aggregate import p95

res = run_pipeline("data/events.ndjson")
checks = [
    res["valid_events"] == 600,
    res["skipped_invalid"] == 180,
    res["duplicates_dropped"] == 100,
    res["services"]["svc-a"] == {"count": 400, "error_count": 40, "p95_ms": 380.0},
    res["services"]["svc-b"] == {"count": 200, "error_count": 40, "p95_ms": 199.0} and p95([]) == 0.0,
]
print("H4:", checks, res)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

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
}

const opts = parseArgs(process.argv.slice(2))
const workRoot = mkdtempSync(join(tmpdir(), `dsh-hard-${opts.label}-`))
if (opts.saveLogs) mkdirSync(opts.saveLogs, { recursive: true })
const results = []

console.log(`=== Hard Benchmark [${opts.label}] patch=${opts.patch} tasks=${opts.tasks.join(',')} ===`)

try {
  for (const id of opts.tasks) {
    const task = TASKS[id]
    if (!task) continue
    const taskDir = join(workRoot, task.name)
    mkdirSync(taskDir, { recursive: true })
    task.setup(taskDir)

    const t0 = Date.now()
    const run = spawnSync(
      opts.dshBin,
      ['--profile', 'headless', '--patch', opts.patch, '--permission-mode', 'danger-full-access', '--json', task.prompt],
      {
        cwd: taskDir,
        encoding: 'utf8',
        timeout: opts.timeout * 1000,
        maxBuffer: 25 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const elapsedS = ((Date.now() - t0) / 1000).toFixed(1)
    const stdout = run.stdout || ''
    if (opts.saveLogs) {
      writeFileSync(join(opts.saveLogs, `${id}_${task.name}.ndjson`), stdout, 'utf8')
      if (run.stderr) writeFileSync(join(opts.saveLogs, `${id}_${task.name}.stderr`), run.stderr, 'utf8')
    }
    const stats = analyzeLogText(stdout, task.name)
    const score = task.verify(taskDir)
    const editErrs = stats.toolErrors.edit || 0
    const totalCalls = Object.values(stats.tools).reduce((a, b) => a + b, 0)
    const timedOut =
      run.error?.code === 'ETIMEDOUT' || run.signal === 'SIGTERM' || run.signal === 'SIGKILL'
    results.push({
      id,
      split: task.split,
      name: task.name,
      elapsedS: Number(elapsedS),
      ...score,
      stats,
      editErrs,
      totalCalls,
      timedOut,
    })
    const n = stats.notices
    console.log(
      `  [${task.split}] ${id} (${task.name}): ${score.passed}/${score.total} | ${elapsedS}s | steps=${stats.steps} calls=${totalCalls} editErr=${editErrs} rep=${stats.repetitionHits} maxTok=${stats.maxTokensHits} to=${timedOut ? 1 : 0} | notices(chk=${n.autoCheck},heal=${n.editHeal},loop=${n.loopHint},miss=${n.missingArtifact + n.missingDep},adapt=${n.failureAdapt},stall=${n.postErrorStall},rec=${n.recovery})`,
    )
    if (score.passed < score.total && score.detail) {
      console.log(`      FAIL_DETAIL: ${score.detail}`)
    }
  }

  for (const split of ['train', 'heldout']) {
    const subset = results.filter((r) => r.split === split)
    if (subset.length === 0) continue
    const p = subset.reduce((a, r) => a + r.passed, 0)
    const m = subset.reduce((a, r) => a + r.total, 0)
    const t = subset.reduce((a, r) => a + r.elapsedS, 0).toFixed(1)
    const st = subset.reduce((a, r) => a + r.stats.steps, 0)
    const cl = subset.reduce((a, r) => a + r.totalCalls, 0)
    console.log(`SPLIT [${split}]: ${p}/${m} passed | time=${t}s | steps=${st} | calls=${cl}`)
  }
  const totPass = results.reduce((a, r) => a + r.passed, 0)
  const totMax = results.reduce((a, r) => a + r.total, 0)
  const totTime = results.reduce((a, r) => a + r.elapsedS, 0).toFixed(1)
  const totSteps = results.reduce((a, r) => a + r.stats.steps, 0)
  const totCalls = results.reduce((a, r) => a + r.totalCalls, 0)
  console.log(`\nSUMMARY [${opts.label}]: ${totPass}/${totMax} passed | total=${totTime}s | steps=${totSteps} | calls=${totCalls}`)
} finally {
  rmSync(workRoot, { recursive: true, force: true })
}
