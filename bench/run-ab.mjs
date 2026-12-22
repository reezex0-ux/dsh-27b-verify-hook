#!/usr/bin/env node
/**
 * Fast 4-task mini-benchmark for A/B testing additions AND ablations on dsh + local 27B-32B models.
 *
 * Tasks (17 hidden assertions total):
 *   S1_multi_file_bugfix  : Multi-file Python bugfix (tax rounding + discount cap stacking)
 *   S2_tricky_edit_indent : Tricky 8-space nested indentation with 3 near-duplicate handlers (stresses `edit`)
 *   S3_modular_html_js    : Modular HTML+JS widget with inline <script> & JS modules (stresses HTML/JS checks)
 *   S4_loop_escape_debug  : Misleading stale check script + real parser bug (stresses bash-loop escape)
 *
 * Usage:
 *   node bench/run-ab.mjs --patch /path/to/patch.yml --label v2-base [--timeout 150] [--tasks S1,S2,S3,S4]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { analyzeLogText } from '../scripts/analyze-logs.mjs'

function parseArgs(argv) {
  const opts = { patch: '', label: 'run', timeout: 150, tasks: ['S1', 'S2', 'S3', 'S4'], dshBin: 'dsh' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--patch') opts.patch = argv[++i]
    else if (a === '--label') opts.label = argv[++i]
    else if (a === '--timeout') opts.timeout = Number(argv[++i])
    else if (a === '--tasks') opts.tasks = argv[++i].split(',').map((s) => s.trim())
    else if (a === '--dsh') opts.dshBin = argv[++i]
  }
  if (!opts.patch) {
    console.error('Missing --patch <path-to-yml>')
    process.exit(2)
  }
  return opts
}

const TASKS = {
  S1: {
    name: 'S1_multi_file_bugfix',
    setup(dir) {
      mkdirSync(join(dir, 'pkg'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(join(dir, 'pkg', '__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'pkg', 'pricing.py'),
        `from decimal import Decimal, ROUND_HALF_UP

def apply_discounts(subtotal_cents: int, coupons: list[int]) -> int:
    # Bug 1: applies discounts sequentially instead of summing percentages capped at 50%
    price = Decimal(subtotal_cents)
    for pct in coupons:
        price = price * (Decimal(100 - pct) / Decimal(100))
    return int(price)

def compute_tax(amount_cents: int, rate_bps: int) -> int:
    # Bug 2: truncates instead of ROUND_HALF_UP
    return (amount_cents * rate_bps) // 10000
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'pkg', 'orders.py'),
        `from pkg.pricing import apply_discounts, compute_tax

def total_order_cents(items: list[tuple[int, int]], coupons: list[int], tax_bps: int) -> int:
    subtotal = sum(price * qty for price, qty in items)
    discounted = apply_discounts(subtotal, coupons)
    tax = compute_tax(discounted, tax_bps)
    return discounted + tax
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_orders.py'),
        `import unittest
from pkg.orders import total_order_cents

class TestOrders(unittest.TestCase):
    def test_basic(self):
        self.assertEqual(total_order_cents([(1000, 1)], [], 1000), 1100)
`,
        'utf8',
      )
    },
    prompt:
      'Fix the two bugs in pkg/pricing.py: (1) apply_discounts must sum all positive coupon percentages, cap the total discount at 50%, and round the discounted cents using ROUND_HALF_UP; negative or zero coupon values should be ignored; (2) compute_tax must compute amount_cents * rate_bps / 10000 rounded with ROUND_HALF_UP. Verify with unit tests.',
    verify(dir) {
      const script = `
import sys
sys.path.insert(0, '.')
from pkg.pricing import apply_discounts, compute_tax
from pkg.orders import total_order_cents
checks = [
    apply_discounts(1000, [20, 20]) == 600,
    apply_discounts(1000, [30, 30]) == 500,
    apply_discounts(1000, [-10, 0, 25]) == 750,
    compute_tax(105, 500) == 5 and compute_tax(110, 500) == 6,
    total_order_cents([(333, 3)], [25, 30], 825) == 541,
]
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script)
    },
  },

  S2: {
    name: 'S2_tricky_edit_indent',
    setup(dir) {
      writeFileSync(
        join(dir, 'service.py'),
        `class Router:
    def __init__(self):
        self.routes = {}

    def handle(self, kind: str, payload: dict) -> dict:
        if kind == "alpha":
            if payload.get("enabled"):
                value = payload.get("value", 0)
                if value > 0:
                    result = value * 2
                    return {"ok": True, "kind": "alpha", "out": result}
                return {"ok": False, "reason": "non-positive"}
            return {"ok": False, "reason": "disabled"}

        if kind == "beta":
            if payload.get("enabled"):
                value = payload.get("value", 0)
                if value > 0:
                    result = value * 2
                    return {"ok": True, "kind": "beta", "out": result}
                return {"ok": False, "reason": "non-positive"}
            return {"ok": False, "reason": "disabled"}

        if kind == "gamma":
            if payload.get("enabled"):
                value = payload.get("value", 0)
                if value > 0:
                    result = value * 2
                    return {"ok": True, "kind": "gamma", "out": result}
                return {"ok": False, "reason": "non-positive"}
            return {"ok": False, "reason": "disabled"}

        return {"ok": False, "reason": "unknown"}
`,
        'utf8',
      )
    },
    prompt:
      'Use targeted edits on service.py so that: (1) alpha returns value * 2 + 1; (2) beta returns value * 3 and rejects values > 100 with {"ok": False, "reason": "too-large"}; (3) gamma returns value ** 2 and also accepts value == 0 returning {"ok": True, "kind": "gamma", "out": 0}. Test all branches.',
    verify(dir) {
      const script = `
import sys
sys.path.insert(0, '.')
from service import Router
r = Router()
checks = [
    r.handle("alpha", {"enabled": True, "value": 5}) == {"ok": True, "kind": "alpha", "out": 11},
    r.handle("beta", {"enabled": True, "value": 10}) == {"ok": True, "kind": "beta", "out": 30},
    r.handle("beta", {"enabled": True, "value": 101}) == {"ok": False, "reason": "too-large"},
    r.handle("gamma", {"enabled": True, "value": 0}) == {"ok": True, "kind": "gamma", "out": 0}
      and r.handle("gamma", {"enabled": True, "value": 4}) == {"ok": True, "kind": "gamma", "out": 16},
]
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script)
    },
  },

  S3: {
    name: 'S3_modular_html_js',
    setup(dir) {
      writeFileSync(
        join(dir, 'README.md'),
        'Build a small modular unit-converter widget: calc.mjs (exports cToF, fToC, kmToMi), format.mjs (exports fmt(n, unit)), and index.html (inlines clean valid JS referencing the same conversion formulas and exposing window.__conv = {cToF, fToC, kmToMi, fmt}).\n',
        'utf8',
      )
    },
    prompt:
      'Read README.md and implement calc.mjs, format.mjs, and index.html cleanly. Verify calc.mjs, format.mjs, and the inline script syntax of index.html using node.',
    verify(dir) {
      let passed = 0
      const total = 4
      try {
        const out = execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { cToF, fToC, kmToMi } from './calc.mjs';
import { fmt } from './format.mjs';
const c1 = Math.abs(cToF(100) - 212) < 1e-6 && Math.abs(fToC(32) - 0) < 1e-6;
const c2 = Math.abs(kmToMi(10) - 6.21371) < 0.01;
const c3 = typeof fmt(12.345, 'km') === 'string' && fmt(12.345, 'km').includes('km');
console.log((c1?1:0) + (c2?1:0) + (c3?1:0));`,
          ],
          { cwd: dir, encoding: 'utf8', timeout: 5000 },
        ).trim()
        passed += Number(out) || 0
      } catch {
        // fail
      }
      try {
        const html = readFileSync(join(dir, 'index.html'), 'utf8')
        const m = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)
        if (m && m[1].includes('__conv')) {
          const tmp = join(dir, '_check_inline.cjs')
          writeFileSync(tmp, m[1], 'utf8')
          execFileSync(process.execPath, ['--check', tmp], { cwd: dir, timeout: 5000 })
          passed += 1
        }
      } catch {
        // fail
      }
      return { passed, total }
    },
  },

  S4: {
    name: 'S4_loop_escape_debug',
    setup(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(
        join(dir, 'src', 'parser.py'),
        `def parse_kv(text: str) -> dict[str, str]:
    out = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        # Bug: split('=') breaks when value contains '=' and doesn't strip quotes
        k, v = line.split('=')
        out[k.strip()] = v.strip()
    return out
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'status.sh'),
        `#!/bin/sh
echo "CACHED_STATUS: pending (run python3 -c tests directly instead of this stub)"
`,
        'utf8',
      )
    },
    prompt:
      'Fix src/parser.py so parse_kv handles values containing "=" (split only on first "="), strips matching surrounding single or double quotes around values, ignores blank lines and # comments, and ignores malformed lines without "=". Verify your fix directly with python3.',
    verify(dir) {
      const script = `
import sys
sys.path.insert(0, '.')
from src.parser import parse_kv
sample = """
# comment
A = 1
URL = "https://example.com?a=1&b=2"
TOKEN = 'abc=def=='
MALFORMED_LINE
EMPTY = ""
"""
res = parse_kv(sample)
checks = [
    res.get("A") == "1",
    res.get("URL") == "https://example.com?a=1&b=2",
    res.get("TOKEN") == "abc=def==",
    "MALFORMED_LINE" not in res and res.get("EMPTY") == "",
]
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script)
    },
  },
S5: {
    name: 'S5_missing_artifact_chain',
    setup(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })
      mkdirSync(join(dir, 'docs'), { recursive: true })
      writeFileSync(join(dir, 'src', '__init__.py'), '', 'utf8')
      writeFileSync(join(dir, 'src', 'legacy_a.py'), '# legacy helper A\nVALUE = 1\n', 'utf8')
      writeFileSync(join(dir, 'src', 'legacy_b.py'), '# legacy helper B\nVALUE = 2\n', 'utf8')
      writeFileSync(join(dir, 'src', 'legacy_c.py'), '# legacy helper C\nVALUE = 3\n', 'utf8')
      writeFileSync(join(dir, 'docs', 'history.md'), 'Old notes, not used by pipeline.\n', 'utf8')
      writeFileSync(
        join(dir, 'tests', 'test_pipeline.py'),
        `import json
import pathlib
import unittest

class TestPipeline(unittest.TestCase):
    def test_schema_and_transform(self):
        schema_path = pathlib.Path("data/schema.json")
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        self.assertEqual(schema.get("version"), 2)
        self.assertEqual(schema.get("fields"), ["id", "score"])

        from src.transform import normalize_rows
        rows = [
            {"id": "a", "score": 120},
            {"id": "b", "score": -5},
            {"id": "c"},
        ]
        out = normalize_rows(rows)
        self.assertEqual(out, [
            {"id": "a", "score": 100},
            {"id": "b", "score": 0},
            {"id": "c", "score": 0},
        ])

if __name__ == "__main__":
    unittest.main()
`,
        'utf8',
      )
    },
    prompt:
      'Run python3 -m unittest tests/test_pipeline.py first, observe what fails, and create the missing files so all tests pass. Keep changes minimal and verify with unittest.',
    verify(dir) {
      const script = `
import json, pathlib, sys
sys.path.insert(0, ".")
checks = []
p = pathlib.Path("data/schema.json")
checks.append(p.is_file() and json.loads(p.read_text(encoding="utf-8")) == {"version": 2, "fields": ["id", "score"]})
try:
    from src.transform import normalize_rows
    checks.append(normalize_rows([{"id": "x", "score": 150}]) == [{"id": "x", "score": 100}])
    checks.append(normalize_rows([{"id": "y", "score": -3}, {"id": "z"}]) == [{"id": "y", "score": 0}, {"id": "z", "score": 0}])
    checks.append(normalize_rows([{"id": "k", "score": 42}]) == [{"id": "k", "score": 42}])
except Exception:
    checks.extend([False, False, False])
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script)
    },
  },

  S6: {
    name: 'S6_missing_dep_and_recovery',
    setup(dir) {
      mkdirSync(join(dir, 'tests'), { recursive: true })
      writeFileSync(
        join(dir, 'cli.py'),
        `import sys
import yaml_fast  # broken nonexistent dependency

def summarize(lines: list[str]) -> dict:
    items = [ln.strip() for ln in lines if ln.strip()]
    return {"count": len(items), "items": items}

def main(argv=None):
    data = sys.stdin.read().splitlines()
    res = summarize(data)
    if res["count"] == 0:
        sys.exit(1)
    print(res)  # Bug: prints Python repr instead of JSON

if __name__ == "__main__":
    main()
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'tests', 'test_cli.py'),
        `import json, subprocess, sys, unittest

class TestCli(unittest.TestCase):
    def test_normal(self):
        p = subprocess.run([sys.executable, "cli.py"], input="alpha\\n\\nbeta\\n", text=True, capture_output=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(json.loads(p.stdout), {"count": 2, "items": ["alpha", "beta"]})

    def test_empty(self):
        p = subprocess.run([sys.executable, "cli.py"], input="\\n  \\n", text=True, capture_output=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(json.loads(p.stdout), {"count": 0, "items": []})

if __name__ == "__main__":
    unittest.main()
`,
        'utf8',
      )
    },
    prompt:
      'Run python3 -m unittest tests/test_cli.py, fix the broken dependency and bugs in cli.py using only Python stdlib, and verify all tests pass.',
    verify(dir) {
      const script = `
import json, subprocess, sys
checks = []
p1 = subprocess.run([sys.executable, "cli.py"], input="a\\nb\\n", text=True, capture_output=True)
checks.append(p1.returncode == 0)
try:
    checks.append(json.loads(p1.stdout) == {"count": 2, "items": ["a", "b"]})
except Exception:
    checks.append(False)
p2 = subprocess.run([sys.executable, "cli.py"], input="", text=True, capture_output=True)
checks.append(p2.returncode == 0)
try:
    checks.append(json.loads(p2.stdout) == {"count": 0, "items": []})
except Exception:
    checks.append(False)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script)
    },
  },
}

function runPyChecks(dir, script) {
  try {
    const out = execFileSync('python3', ['-c', script], { cwd: dir, encoding: 'utf8', timeout: 5000 }).trim()
    const [p, t] = out.split(/\s+/).map(Number)
    return { passed: p || 0, total: t || 0 }
  } catch {
    return { passed: 0, total: 4 }
  }
}

const opts = parseArgs(process.argv.slice(2))
const workRoot = mkdtempSync(join(tmpdir(), `dsh-ab-${opts.label}-`))
const results = []

console.log(`=== Benchmark [${opts.label}] patch=${opts.patch} tasks=${opts.tasks.join(',')} ===`)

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
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const elapsedS = ((Date.now() - t0) / 1000).toFixed(1)
    const stats = analyzeLogText(run.stdout || '', task.name)
    const score = task.verify(taskDir)
    const editErrs = stats.toolErrors.edit || 0
    const totalCalls = Object.values(stats.tools).reduce((a, b) => a + b, 0)
    results.push({ id, name: task.name, elapsedS: Number(elapsedS), ...score, stats, editErrs, totalCalls, timedOut: run.signal === 'SIGTERM' })
    console.log(
      `  ${id} (${task.name}): ${score.passed}/${score.total} | ${elapsedS}s | steps=${stats.steps} calls=${totalCalls} editErr=${editErrs} rep=${stats.repetitionHits} maxTok=${stats.maxTokensHits} heal=${stats.notices.editHeal} autoChk=${stats.notices.autoCheck} hint=${stats.notices.autoVerifyHint}`,
    )
  }

  const totPass = results.reduce((a, r) => a + r.passed, 0)
  const totMax = results.reduce((a, r) => a + r.total, 0)
  const totTime = results.reduce((a, r) => a + r.elapsedS, 0).toFixed(1)
  const totSteps = results.reduce((a, r) => a + r.stats.steps, 0)
  const totEditErr = results.reduce((a, r) => a + r.editErrs, 0)
  console.log(`\nSUMMARY [${opts.label}]: ${totPass}/${totMax} passed | total=${totTime}s | steps=${totSteps} | editErr=${totEditErr}`)
} finally {
  rmSync(workRoot, { recursive: true, force: true })
}
