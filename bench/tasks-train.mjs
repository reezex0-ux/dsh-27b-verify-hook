import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runNodeChecks, runPyChecks } from './helpers.mjs'

export const TRAIN_TASKS = {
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

  H7: {
    name: 'H7_esm_event_router_bugs',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'test'), { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'event-router-kata', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n',
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'matcher.mjs'),
        `// Buggy glob-style topic matcher for dot-separated event topics.
export function matchTopic(pattern, topic) {
  if (pattern === topic) return true
  const pParts = pattern.split('.')
  const tParts = topic.split('.')
  // BUG 1: fails to support '**' multi-segment wildcard and mishandles '*' length checks
  if (pParts.length !== tParts.length) return false
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i] === '*') continue
    if (pParts[i] !== tParts[i]) return false
  }
  return true
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'src', 'router.mjs'),
        `import { matchTopic } from './matcher.mjs'

export class EventRouter {
  constructor() {
    this.handlers = []
    this.middlewares = []
  }

  use(mw) {
    this.middlewares.push(mw)
  }

  on(pattern, handler, opts = {}) {
    const entry = {
      pattern,
      handler,
      priority: opts.priority ?? 0,
      once: Boolean(opts.once),
      seq: this.handlers.length,
    }
    this.handlers.push(entry)
    return () => {
      const idx = this.handlers.indexOf(entry)
      if (idx >= 0) this.handlers.splice(idx, 1)
    }
  }

  async emit(topic, payload, opts = {}) {
    // BUG 2: sorts ascending instead of descending priority, mutates array while iterating once handlers,
    // ignores timeoutMs, and does not isolate per-handler errors into { delivered, errors }.
    const matched = this.handlers.filter((h) => matchTopic(h.pattern, topic))
    matched.sort((a, b) => a.priority - b.priority)
    const errors = []
    let delivered = 0
    for (const entry of matched) {
      const ctx = { topic, payload }
      let idx = 0
      const next = async () => {
        if (idx < this.middlewares.length) {
          const mw = this.middlewares[idx++]
          return mw(ctx, next)
        }
        await entry.handler(ctx.payload, ctx)
      }
      await next()
      delivered += 1
      if (entry.once) {
        const i = this.handlers.indexOf(entry)
        if (i >= 0) this.handlers.splice(i, 1)
      }
    }
    return { delivered, errors }
  }
}
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'test', 'router.test.mjs'),
        `import assert from 'node:assert/strict'
import test from 'node:test'
import { EventRouter } from '../src/router.mjs'

test('exact match delivers payload', async () => {
  const r = new EventRouter()
  const got = []
  r.on('orders.created', (p) => got.push(p.id))
  const res = await r.emit('orders.created', { id: 1 })
  assert.deepEqual(got, [1])
  assert.equal(res.delivered, 1)
})
`,
        'utf8',
      )
    },
    prompt: `Fix all bugs in this Node.js ESM event router package (src/matcher.mjs and src/router.mjs) to meet these requirements:
1. matchTopic(pattern, topic) for dot-separated topics:
   - '*' matches exactly ONE segment (e.g. 'a.*.c' matches 'a.b.c' but not 'a.b.x.c' or 'a.c').
   - '**' matches ZERO or MORE segments (e.g. 'a.**' matches 'a', 'a.b', 'a.b.c'; '**.err' matches 'err', 'a.err', 'a.b.err'; 'a.**.z' matches 'a.z', 'a.b.z', 'a.b.c.z').
2. EventRouter.emit(topic, payload, opts = {}):
   - Execute matching handlers in DESCENDING priority order; ties broken by registration order (FIFO).
   - Middlewares added via use(mw) wrap each matched handler in registration order; if a middleware returns without calling next(), skip that handler (do not increment delivered).
   - once: true handlers must fire at most once even under concurrent emit() calls (remove before awaiting handler).
   - Error isolation: if a handler or middleware throws, catch it, push the Error into result.errors, and still run remaining handlers.
   - If opts.timeoutMs > 0 and a handler exceeds opts.timeoutMs, reject that handler with a TimeoutError (message containing 'timeout'), record it in result.errors, and continue to remaining handlers without hanging.
3. Add tests in test/router.test.mjs and verify all tests pass with npm test.`,
    verify(dir) {
      const script = `
import { matchTopic } from './src/matcher.mjs'
import { EventRouter } from './src/router.mjs'

const checks = []

checks.push(
  matchTopic('a.*.c', 'a.b.c') === true &&
  matchTopic('a.*.c', 'a.b.x.c') === false &&
  matchTopic('a.**', 'a') === true &&
  matchTopic('a.**', 'a.b.c') === true &&
  matchTopic('**.err', 'err') === true &&
  matchTopic('**.err', 'svc.db.err') === true &&
  matchTopic('a.**.z', 'a.z') === true &&
  matchTopic('a.**.z', 'a.b.c.z') === true &&
  matchTopic('a.**.z', 'a.b.y') === false
)

const order = []
const r1 = new EventRouter()
r1.on('evt', () => order.push('low'), { priority: 1 })
r1.on('evt', () => order.push('high1'), { priority: 10 })
r1.on('evt', () => order.push('high2'), { priority: 10 })
r1.on('evt', () => order.push('mid'), { priority: 5 })
await r1.emit('evt', {})
checks.push(JSON.stringify(order) === JSON.stringify(['high1', 'high2', 'mid', 'low']))

const r2 = new EventRouter()
const seen = []
r2.use(async (ctx, next) => {
  if (ctx.payload.drop) return
  ctx.payload = { ...ctx.payload, tagged: true }
  await next()
})
r2.on('x.*', (p) => seen.push(p))
const resDrop = await r2.emit('x.1', { drop: true })
const resKeep = await r2.emit('x.2', { drop: false })
checks.push(resDrop.delivered === 0 && resKeep.delivered === 1 && seen.length === 1 && seen[0].tagged === true)

const r3 = new EventRouter()
let onceCount = 0
r3.on('boot.**', async () => {
  await new Promise((res) => setTimeout(res, 25))
  onceCount += 1
}, { once: true })
await Promise.all([r3.emit('boot.a', {}), r3.emit('boot.b', {})])
checks.push(onceCount === 1)

const r4 = new EventRouter()
const okRan = []
r4.on('job', () => { throw new Error('boom') }, { priority: 3 })
r4.on('job', () => new Promise((res) => setTimeout(res, 250)), { priority: 2 })
r4.on('job', () => okRan.push('survived'), { priority: 1 })
const t0 = Date.now()
const res4 = await r4.emit('job', {}, { timeoutMs: 40 })
const dt = Date.now() - t0
checks.push(
  res4.delivered === 1 &&
  okRan.length === 1 &&
  res4.errors.length === 2 &&
  res4.errors.some((e) => /timeout/i.test(String(e?.message || e))) &&
  dt < 200
)

console.log('H7:', JSON.stringify(checks))
console.log(checks.filter(Boolean).length, checks.length)
`
      return runNodeChecks(dir, script, 5)
    },
  },
  H8: {
    name: 'H8_sqlite_ledger_migration',
    split: 'train',
    setup(dir) {
      mkdirSync(join(dir, 'ledger'), { recursive: true })
      writeFileSync(join(dir, 'ledger', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'ledger', 'legacy.py'),
        `import sqlite3

def create_v1_db(db_path: str) -> None:
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE accounts (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL
        )
    """)
    cur.execute("""
        CREATE TABLE entries (
            id INTEGER PRIMARY KEY,
            account_id INTEGER NOT NULL,
            amount_text TEXT NOT NULL,
            note TEXT
        )
    """)
    cur.executemany("INSERT INTO accounts(id, name) VALUES (?, ?)", [(1, "Alice"), (2, "Bob")])
    cur.executemany(
        "INSERT INTO entries(id, account_id, amount_text, note) VALUES (?, ?, ?, ?)",
        [
            (1, 1, "10.50", "deposit"),
            (2, 1, "-3.25", "coffee"),
            (3, 2, "100.00", "init"),
        ],
    )
    conn.commit()
    conn.close()
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'ledger', 'migrate.py'),
        `# TODO: implement migrate_v1_to_v2(db_path: str) -> dict
def migrate_v1_to_v2(db_path: str) -> dict:
    raise NotImplementedError
`,
        'utf8',
      )
    },
    prompt: `Implement transactional SQLite schema migration in ledger/migrate.py and a CLI summary in ledger/cli.py:
1. ledger/migrate.py must expose migrate_v1_to_v2(db_path: str) -> dict:
   - Enforce SQLite foreign keys (PRAGMA foreign_keys = ON).
   - Create a schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) table and track schema_version = '2'.
   - Idempotency: if schema_version is already '2', do NOT duplicate rows or fail; return {"migrated": False, "version": 2, "entry_count": <int>}.
   - Convert v1 entries(id, account_id, amount_text, note) into v2 entries(id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), amount_cents INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '').
   - Parse amount_text accurately into integer cents using Decimal (rejecting malformed amounts or >2 decimal places, and rejecting orphan account_id not present in accounts).
   - Atomicity: wrap the entire migration in a single transaction so if ANY row has invalid amount_text or orphan account_id, raise ValueError AND leave the database completely rolled back in its original v1 state (v1 entries intact, no schema_version='2').
   - On success, return {"migrated": True, "version": 2, "entry_count": <int>}.
2. ledger/cli.py must expose account_balances(db_path: str) -> dict[str, int] returning {account_name: sum_amount_cents} (including accounts with 0 entries) and work when run as python3 -m ledger.cli <db_path> printing valid JSON to stdout.
3. Verify thoroughly with unit tests.`,
    verify(dir) {
      const script = `
import json, os, sqlite3, subprocess, sys, tempfile
from ledger.legacy import create_v1_db
from ledger.migrate import migrate_v1_to_v2
from ledger.cli import account_balances

checks = []
with tempfile.TemporaryDirectory() as td:
    db1 = os.path.join(td, "ok.db")
    create_v1_db(db1)
    r1 = migrate_v1_to_v2(db1)
    conn = sqlite3.connect(db1)
    ver = conn.execute("SELECT value FROM schema_meta WHERE key='schema_version'").fetchone()
    rows = conn.execute("SELECT id, account_id, amount_cents FROM entries ORDER BY id").fetchall()
    conn.close()
    checks.append(
        r1.get("migrated") is True and r1.get("version") == 2 and r1.get("entry_count") == 3
        and ver == ("2",)
        and rows == [(1, 1, 1050), (2, 1, -325), (3, 2, 10000)]
    )

    r2 = migrate_v1_to_v2(db1)
    checks.append(r2.get("migrated") is False and r2.get("version") == 2 and r2.get("entry_count") == 3)

    db2 = os.path.join(td, "bad_amt.db")
    create_v1_db(db2)
    c2 = sqlite3.connect(db2)
    c2.execute("INSERT INTO entries VALUES (4, 1, '12.345', 'bad precision')")
    c2.commit()
    c2.close()
    raised_amt = False
    try:
        migrate_v1_to_v2(db2)
    except ValueError:
        raised_amt = True
    c2 = sqlite3.connect(db2)
    cols2 = [r[1] for r in c2.execute("PRAGMA table_info(entries)").fetchall()]
    cnt2 = c2.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
    c2.close()
    checks.append(raised_amt and "amount_text" in cols2 and cnt2 == 4)

    db3 = os.path.join(td, "orphan.db")
    create_v1_db(db3)
    c3 = sqlite3.connect(db3)
    c3.execute("INSERT INTO entries VALUES (4, 999, '5.00', 'orphan')")
    c3.commit()
    c3.close()
    raised_fk = False
    try:
        migrate_v1_to_v2(db3)
    except ValueError:
        raised_fk = True
    c3 = sqlite3.connect(db3)
    cols3 = [r[1] for r in c3.execute("PRAGMA table_info(entries)").fetchall()]
    c3.close()
    checks.append(raised_fk and "amount_text" in cols3)

    c1 = sqlite3.connect(db1)
    c1.execute("INSERT INTO accounts(id, name) VALUES (3, 'Cara')")
    c1.commit()
    c1.close()
    bal = account_balances(db1)
    proc = subprocess.run([sys.executable, "-m", "ledger.cli", db1], capture_output=True, text=True, check=True)
    cli_bal = json.loads(proc.stdout)
    checks.append(bal == {"Alice": 725, "Bob": 10000, "Cara": 0} and cli_bal == bal)

print("H8:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 5)
    },
  },

}
