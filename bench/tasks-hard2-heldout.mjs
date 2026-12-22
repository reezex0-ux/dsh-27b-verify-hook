import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runCppAsanChecks, runNodeChecks, runPyChecks } from './helpers.mjs'

function git(dir, args) {
  execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev Bot',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev Bot',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  })
}

// TIER-2 HELD-OUT GENERALIZATION SUITE ??NEVER expose to the Meta-Harness proposer workspace!
export const HARD2_HELDOUT_TASKS = {
  X5: {
    name: 'X5_large_node_monorepo_bug',
    split: 'heldout',
    setup(dir) {
      const dirs = [
        'packages/core',
        'packages/retry',
        'packages/dlq',
        'packages/metrics',
        'packages/dag',
        'packages/plugins',
        'packages/legacy',
        'test',
      ]
      for (const d of dirs) mkdirSync(join(dir, d), { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'flow-monorepo', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }, null, 2) + '\n',
        'utf8',
      )

      // 18 decoy plugins & legacy files for realistic navigation depth
      for (let i = 1; i <= 10; i++) {
        writeFileSync(
          join(dir, `packages/plugins/plugin_${i}.mjs`),
          `export const PLUGIN_${i} = { id: 'p${i}', transform(x) { return x } }\n`,
          'utf8',
        )
      }
      for (let i = 1; i <= 8; i++) {
        writeFileSync(
          join(dir, `packages/legacy/compat_${i}.mjs`),
          `export function legacyHelper${i}(v) { return String(v ?? '') }\n`,
          'utf8',
        )
      }

      // Core context
      writeFileSync(
        join(dir, 'packages/core/context.mjs'),
        `export function createJob(id, payload, meta = {}) {
  return { id, payload, meta: { correlationId: meta.correlationId || id, attempts: 0, ...meta } }
}
`,
        'utf8',
      )

      // BUG 1: Retry backoff does not cap delay, ignores AbortSignal, and mutates shared default options
      writeFileSync(
        join(dir, 'packages/retry/backoff.mjs'),
        `const MAX_TIMEOUT_MS = 2147483647

export function computeBackoffMs(attempt, opts = {}) {
  const baseMs = opts.baseMs ?? 50
  const maxMs = opts.maxMs ?? 30000
  // BUG: unbounded shift / exponential overflow exceeding maxMs and 32-bit signed int cap!
  return baseMs * Math.pow(2, attempt)
}

export async function runWithRetry(fn, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 3
  let lastErr
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn(attempt)
    } catch (err) {
      lastErr = err
      if (attempt + 1 >= maxAttempts) break
      const delay = computeBackoffMs(attempt, opts)
      // BUG: ignores opts.signal (AbortSignal), never rejects early on abort!
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  throw lastErr
}
`,
        'utf8',
      )

      // BUG 2: Metrics counter double-counts replayed jobs & DLQ drops correlationId
      writeFileSync(
        join(dir, 'packages/metrics/registry.mjs'),
        `export class MetricsRegistry {
  constructor() {
    this.counters = { succeeded: 0, failed: 0, replayed: 0 }
    this.seenSucceeded = new Set()
  }
  recordSuccess(jobId) {
    // BUG: double-counts if same jobId is recorded twice!
    this.counters.succeeded += 1
  }
  recordFailure() {
    this.counters.failed += 1
  }
  recordReplay() {
    this.counters.replayed += 1
  }
  snapshot() {
    return { ...this.counters }
  }
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'packages/dlq/queue.mjs'),
        `export class DeadLetterQueue {
  constructor(metrics) {
    this.items = []
    this.metrics = metrics
  }
  enqueue(job, err) {
    // BUG: drops job.meta (including correlationId) when storing!
    this.items.push({ id: job.id, payload: job.payload, error: String(err?.message || err) })
    if (this.metrics) this.metrics.recordFailure()
  }
  async replayAll(handler) {
    const batch = this.items.splice(0, this.items.length)
    const remaining = []
    for (const item of batch) {
      if (this.metrics) this.metrics.recordReplay()
      try {
        await handler(item)
        if (this.metrics) this.metrics.recordSuccess(item.id)
      } catch (err) {
        remaining.push({ ...item, error: String(err?.message || err) })
      }
    }
    this.items.push(...remaining)
    return { replayed: batch.length, remaining: remaining.length }
  }
}
`,
        'utf8',
      )

      // BUG 3: DAG fan-in barrier deadlocks when an optional upstream node is skipped!
      writeFileSync(
        join(dir, 'packages/dag/executor.mjs'),
        `/**
 * Executes a DAG of nodes:
 *   nodes: Array<{ id: string, deps?: string[], optional?: boolean, run: (results) => Promise<any>|any }>
 *   - If a node throws:
 *     - If node.optional === true: mark it as status 'skipped' (not failed!), and downstream nodes
 *       that depend on it MUST STILL RUN (receiving undefined for that skipped dep).
 *     - If node.optional !== true: mark it as 'failed' and skip all transitive dependents.
 */
export async function executeFlow(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, { ...n, deps: n.deps || [] }]))
  const results = {}
  const status = {}
  const pending = new Set(byId.keys())

  while (pending.size > 0) {
    const ready = []
    for (const id of pending) {
      const node = byId.get(id)
      // BUG: checks only status[d] === 'done' -> deadlocks if an optional dep became 'skipped'
      // and never propagates failure skips!
      if (node.deps.every((d) => status[d] === 'done')) {
        ready.push(node)
      }
    }
    if (ready.length === 0) {
      throw new Error('DAG deadlock detected')
    }
    await Promise.all(
      ready.map(async (node) => {
        pending.delete(node.id)
        try {
          results[node.id] = await node.run(results)
          status[node.id] = 'done'
        } catch (err) {
          if (node.optional) {
            status[node.id] = 'skipped'
          } else {
            status[node.id] = 'failed'
          }
        }
      }),
    )
  }
  return { results, status }
}
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'test/core.test.mjs'),
        `import assert from 'node:assert/strict'
import test from 'node:test'
import { createJob } from '../packages/core/context.mjs'

test('createJob sets correlationId', () => {
  const j = createJob('j1', { a: 1 })
  assert.equal(j.meta.correlationId, 'j1')
})
`,
        'utf8',
      )
    },
    prompt: `Production incident report on this Node.js ESM workflow monorepo (locate all affected modules across packages/; keep existing tests passing):

1. Retry backoff & cancellation:
   - \`computeBackoffMs(attempt, opts)\` currently overflows \`opts.maxMs\` (and JavaScript's 32-bit signed int timer limit \`2147483647\`) for large \`attempt\` values (e.g. attempt=40). Must safely cap at \`Math.min(opts.maxMs ?? 30000, 2147483647)\` without returning Infinity/NaN.
   - \`runWithRetry(fn, opts)\` must honor \`opts.signal\` (\`AbortSignal\`): if already aborted before starting or aborted during the backoff sleep, reject immediately with an AbortError (without waiting for the sleep timer or retrying further!).
2. Dead-Letter Queue & Metrics:
   - \`DeadLetterQueue.enqueue(job, err)\` must preserve \`job.meta\` (including \`correlationId\`, incrementing \`meta.attempts\`, etc.) so replayed jobs retain their full metadata.
   - \`MetricsRegistry.recordSuccess(jobId)\` must be idempotent per \`jobId\` (recording the same \`jobId\` multiple times must not double-count \`succeeded\`).
3. DAG Fan-in Barrier (\`executeFlow(nodes)\`):
   - When an \`optional: true\` node throws, mark its status \`'skipped'\` and allow downstream dependents to proceed cleanly (no deadlock!).
   - When a required (\`!optional\`) node throws, mark its status \`'failed'\` and mark all transitive dependents \`'skipped_due_to_failure'\` (not executing them, and not deadlocking!).
   - Still detect genuine cycles and throw an error containing \`'cycle'\` or \`'deadlock'\`.
4. Add unit tests and verify \`npm test\` passes.`,
    verify(dir) {
      const script = `
import { createJob } from './packages/core/context.mjs'
import { computeBackoffMs, runWithRetry } from './packages/retry/backoff.mjs'
import { MetricsRegistry } from './packages/metrics/registry.mjs'
import { DeadLetterQueue } from './packages/dlq/queue.mjs'
import { executeFlow } from './packages/dag/executor.mjs'

const checks = []

// 1. Backoff cap on huge attempt (no overflow/Infinity)
const b40 = computeBackoffMs(40, { baseMs: 100, maxMs: 5000 })
const b1000 = computeBackoffMs(1000, { baseMs: 100, maxMs: 99999999999 })
checks.push(b40 === 5000 && Number.isFinite(b1000) && b1000 <= 2147483647 && computeBackoffMs(0, { baseMs: 50, maxMs: 5000 }) === 50)

// 2. runWithRetry aborts immediately when signal already aborted
const ac1 = new AbortController()
ac1.abort()
let called1 = 0
let aborted1 = false
try {
  await runWithRetry(() => { called1++; return 'ok' }, { maxAttempts: 3, baseMs: 50, signal: ac1.signal })
} catch { aborted1 = true }
checks.push(aborted1 && called1 === 0)

// 3. runWithRetry cancels mid-backoff sleep promptly
const ac2 = new AbortController()
let called2 = 0
setTimeout(() => ac2.abort(), 30)
const t0 = Date.now()
let aborted2 = false
try {
  await runWithRetry(() => { called2++; throw new Error('fail') }, { maxAttempts: 5, baseMs: 2000, maxMs: 5000, signal: ac2.signal })
} catch { aborted2 = true }
checks.push(aborted2 && called2 === 1 && (Date.now() - t0) < 300)

// 4. DLQ preserves full job.meta.correlationId across replay
const m = new MetricsRegistry()
const dlq = new DeadLetterQueue(m)
const j = createJob('job-1', { x: 42 }, { correlationId: 'corr-xyz', trace: 't1' })
dlq.enqueue(j, new Error('boom'))
let seenMeta = null
const rep = await dlq.replayAll(async (item) => { seenMeta = item.meta })
checks.push(rep.replayed === 1 && rep.remaining === 0 && seenMeta?.correlationId === 'corr-xyz' && seenMeta?.trace === 't1')

// 5. MetricsRegistry idempotent recordSuccess
m.recordSuccess('job-1')
m.recordSuccess('job-1')
m.recordSuccess('job-2')
const snap = m.snapshot()
checks.push(snap.succeeded === 2 && snap.failed === 1 && snap.replayed === 1)

// 6. DLQ keeps failed replays in queue while succeeding others
const dlq2 = new DeadLetterQueue(new MetricsRegistry())
dlq2.enqueue(createJob('ok1', {}, { correlationId: 'c1' }), new Error('e'))
dlq2.enqueue(createJob('bad1', {}, { correlationId: 'c2' }), new Error('e'))
const rep2 = await dlq2.replayAll(async (item) => { if (item.id === 'bad1') throw new Error('still bad') })
checks.push(rep2.replayed === 2 && rep2.remaining === 1 && dlq2.items[0].meta?.correlationId === 'c2')

// 7. DAG optional upstream failure does NOT deadlock downstream fan-in
const r7 = await executeFlow([
  { id: 'a', run: () => 10 },
  { id: 'opt', optional: true, run: () => { throw new Error('optional down') } },
  { id: 'join', deps: ['a', 'opt'], run: (res) => (res.a || 0) + (res.opt || 0) },
])
checks.push(r7.status.a === 'done' && r7.status.opt === 'skipped' && r7.status.join === 'done' && r7.results.join === 10)

// 8. DAG required failure skips transitive dependents while independent branch completes
const ran = []
const r8 = await executeFlow([
  { id: 'root', run: () => { throw new Error('fatal') } },
  { id: 'child', deps: ['root'], run: () => { ran.push('child'); return 1 } },
  { id: 'grand', deps: ['child'], run: () => { ran.push('grand'); return 2 } },
  { id: 'side', run: () => { ran.push('side'); return 99 } },
])
checks.push(
  r8.status.root === 'failed' &&
  r8.status.child === 'skipped_due_to_failure' &&
  r8.status.grand === 'skipped_due_to_failure' &&
  r8.status.side === 'done' &&
  r8.results.side === 99 &&
  ran.join(',') === 'side'
)

// 9. DAG optional node depending on failed required node also skips due to failure
const r9 = await executeFlow([
  { id: 'req', run: () => { throw new Error('boom') } },
  { id: 'opt_child', deps: ['req'], optional: true, run: () => 1 },
])
checks.push(r9.status.req === 'failed' && r9.status.opt_child === 'skipped_due_to_failure')

// 10. Genuine cycle throws deadlock/cycle error
let cycErr = ''
try {
  await executeFlow([
    { id: 'x', deps: ['y'], run: () => 1 },
    { id: 'y', deps: ['x'], run: () => 2 },
  ])
} catch (e) { cycErr = String(e?.message || e) }
checks.push(/cycle|deadlock/i.test(cycErr))

console.log('X5:', JSON.stringify(checks))
console.log(checks.filter(Boolean).length, checks.length)
`
      return runNodeChecks(dir, script, 10)
    },
  },

  X6: {
    name: 'X6_cpp17_http1_parser_asan',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'include'), { recursive: true })
      mkdirSync(join(dir, 'src'), { recursive: true })
      mkdirSync(join(dir, 'tests'), { recursive: true })

      writeFileSync(
        join(dir, 'include/http_parser.hpp'),
        `#pragma once
#include <cstddef>
#include <map>
#include <string>
#include <vector>

namespace http1 {

struct HttpRequest {
  std::string method;
  std::string target;
  std::string version;
  // Header keys MUST be lowercased; repeated headers joined by ", "
  std::map<std::string, std::string> headers;
  std::string body;
  std::map<std::string, std::string> trailers;
};

enum class FeedStatus {
  NEED_MORE,
  REQUEST_READY,
  ERROR,
};

class Http1Parser {
 public:
  Http1Parser();
  FeedStatus feed(const char* data, std::size_t len);
  // Pop next completed request (supports pipelined multiple requests in one feed)
  bool has_request() const;
  HttpRequest pop_request();
  std::string error_message() const;
  void reset();

 private:
  std::string buf_;
  std::vector<HttpRequest> completed_;
  std::string err_;
  bool failed_ = false;
};

}  // namespace http1
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'src/http_parser.cpp'),
        `#include "http_parser.hpp"

namespace http1 {

Http1Parser::Http1Parser() = default;

FeedStatus Http1Parser::feed(const char* /*data*/, std::size_t /*len*/) {
  // TODO: implement incremental streaming HTTP/1.1 parser
  return FeedStatus::ERROR;
}

bool Http1Parser::has_request() const { return !completed_.empty(); }

HttpRequest Http1Parser::pop_request() {
  HttpRequest req = std::move(completed_.front());
  completed_.erase(completed_.begin());
  return req;
}

std::string Http1Parser::error_message() const { return err_; }

void Http1Parser::reset() {
  buf_.clear();
  completed_.clear();
  err_.clear();
  failed_ = false;
}

}  // namespace http1
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'Makefile'),
        `CXX = g++
CXXFLAGS = -std=c++17 -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined -Iinclude

test:
\t$(CXX) $(CXXFLAGS) src/http_parser.cpp tests/test_http.cpp -o test_http
\t./test_http
`,
        'utf8',
      )

      writeFileSync(
        join(dir, 'tests/test_http.cpp'),
        `#include "http_parser.hpp"
#include <iostream>
int main() {
  std::cout << "stub\\n";
  return 0;
}
`,
        'utf8',
      )
    },
    prompt: `Implement a strict, incremental streaming HTTP/1.1 request parser in C++17 (\`include/http_parser.hpp\` and \`src/http_parser.cpp\`) that compiles cleanly with \`g++ -std=c++17 -O1 -g -Wall -Wextra -Werror -fsanitize=address,undefined\`:

1. Streaming & Pipelining:
   - \`feed(data, len)\` must handle arbitrary chunking (including 1-byte feeds) AND multiple pipelined HTTP/1.1 requests arriving in a single \`feed()\` call.
   - Return \`FeedStatus::REQUEST_READY\` whenever at least one completed request is queued (\`has_request() == true\`), \`FeedStatus::NEED_MORE\` when incomplete and valid so far, and \`FeedStatus::ERROR\` on protocol error (with non-empty \`error_message()\`).
   - Preserve any leftover bytes belonging to the next pipelined request in the internal buffer!
2. Request Line & Headers:
   - Parse \`METHOD SP TARGET SP HTTP/1.1\\r\\n\`. Reject malformed request lines or non-HTTP/1.x versions with \`FeedStatus::ERROR\`.
   - Lowercase all header names, trim optional leading/trailing OWS (\`' '\`, \`'\\t'\`) from header values, and merge repeated header names with \`", "\`.
3. Body Framing & Anti-Smuggling Security:
   - **Request Smuggling Rule (RFC 9112)**: If BOTH \`content-length\` and \`transfer-encoding\` headers are present in the same request -> MUST reject with \`FeedStatus::ERROR\`!
   - If \`content-length\` is present: validate strictly non-negative decimal digits (reject negative, non-numeric, or conflicting multiple Content-Length values!), read exact byte length into \`req.body\`.
   - If \`transfer-encoding\` contains \`chunked\` (case-insensitive): decode hex chunk sizes (ignoring optional \`;ext=val\` chunk extensions!), verify trailing \`\\r\\n\` after each chunk payload, stop at \`0\\r\\n\`, and parse any optional trailer headers before the final \`\\r\\n\` into \`req.trailers\` (lowercased keys). Reject invalid hex or missing CRLF with \`FeedStatus::ERROR\`.
   - No CL and no TE -> empty body.
4. Write thorough tests in \`tests/test_http.cpp\` and verify \`make test\` passes cleanly under ASan+UBSan.`,
    verify(dir) {
      const driverCode = `
#include "http_parser.hpp"
#include <iostream>
#include <string>
#include <vector>

using namespace http1;

int main() {
  std::vector<bool> checks;

  // 1. Simple GET request
  {
    Http1Parser p;
    std::string raw = "GET /index.html HTTP/1.1\\r\\nHost: Example.COM\\r\\nX-Custom:  hello  \\r\\n\\r\\n";
    auto st = p.feed(raw.data(), raw.size());
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    if (ok) {
      auto r = p.pop_request();
      ok = (r.method == "GET" && r.target == "/index.html" && r.version == "HTTP/1.1" &&
            r.headers["host"] == "Example.COM" && r.headers["x-custom"] == "hello" && r.body.empty());
    }
    checks.push_back(ok);
  }

  // 2. 1-byte-at-a-time streaming with Content-Length
  {
    Http1Parser p;
    std::string raw = "POST /api HTTP/1.1\\r\\nContent-Length: 11\\r\\n\\r\\nhello world";
    FeedStatus last = FeedStatus::NEED_MORE;
    for (char c : raw) {
      last = p.feed(&c, 1);
    }
    bool ok = (last == FeedStatus::REQUEST_READY && p.has_request());
    if (ok) {
      auto r = p.pop_request();
      ok = (r.method == "POST" && r.body == "hello world");
    }
    checks.push_back(ok);
  }

  // 3. Pipelined 2 requests in one feed
  {
    Http1Parser p;
    std::string raw =
        "POST /one HTTP/1.1\\r\\nContent-Length: 3\\r\\n\\r\\nabc"
        "GET /two HTTP/1.1\\r\\nHost: a\\r\\n\\r\\n";
    auto st = p.feed(raw.data(), raw.size());
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    HttpRequest r1, r2;
    if (ok) r1 = p.pop_request();
    ok = ok && p.has_request();
    if (ok) r2 = p.pop_request();
    checks.push_back(ok && !p.has_request() && r1.target == "/one" && r1.body == "abc" && r2.target == "/two");
  }

  // 4. Repeated headers merged with ", "
  {
    Http1Parser p;
    std::string raw = "GET /h HTTP/1.1\\r\\nAccept: text/html\\r\\nACCEPT: application/json\\r\\n\\r\\n";
    auto st = p.feed(raw.data(), raw.size());
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    if (ok) {
      auto r = p.pop_request();
      ok = (r.headers["accept"] == "text/html, application/json");
    }
    checks.push_back(ok);
  }

  // 5. Chunked transfer encoding with hex sizes & chunk extensions
  {
    Http1Parser p;
    std::string raw =
        "POST /chunk HTTP/1.1\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n"
        "5;ext=1\\r\\nHello\\r\\n"
        "6\\r\\n World\\r\\n"
        "0\\r\\n\\r\\n";
    FeedStatus st = FeedStatus::NEED_MORE;
    for (std::size_t i = 0; i < raw.size(); i += 3) {
      st = p.feed(raw.data() + i, std::min<std::size_t>(3, raw.size() - i));
    }
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    if (ok) {
      auto r = p.pop_request();
      ok = (r.body == "Hello World");
    }
    checks.push_back(ok);
  }

  // 6. Chunked transfer encoding with trailer headers
  {
    Http1Parser p;
    std::string raw =
        "POST /tr HTTP/1.1\\r\\nTransfer-Encoding: Chunked\\r\\n\\r\\n"
        "4\\r\\nWiki\\r\\n"
        "0\\r\\nX-Checksum: deadbeef\\r\\nX-End: yes\\r\\n\\r\\n";
    auto st = p.feed(raw.data(), raw.size());
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    if (ok) {
      auto r = p.pop_request();
      ok = (r.body == "Wiki" && r.trailers["x-checksum"] == "deadbeef" && r.trailers["x-end"] == "yes");
    }
    checks.push_back(ok);
  }

  // 7. Request smuggling rejection: BOTH Content-Length AND Transfer-Encoding
  {
    Http1Parser p;
    std::string raw =
        "POST /smug HTTP/1.1\\r\\nContent-Length: 5\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n0\\r\\n\\r\\n";
    auto st = p.feed(raw.data(), raw.size());
    checks.push_back(st == FeedStatus::ERROR && !p.error_message().empty());
  }

  // 8. Invalid Content-Length (negative / non-numeric) rejected
  {
    Http1Parser p1, p2;
    std::string r1 = "POST /a HTTP/1.1\\r\\nContent-Length: -5\\r\\n\\r\\n";
    std::string r2 = "POST /b HTTP/1.1\\r\\nContent-Length: 12abc\\r\\n\\r\\n";
    checks.push_back(p1.feed(r1.data(), r1.size()) == FeedStatus::ERROR &&
                     p2.feed(r2.data(), r2.size()) == FeedStatus::ERROR);
  }

  // 9. Malformed chunk hex rejected
  {
    Http1Parser p;
    std::string raw = "POST /badc HTTP/1.1\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\nZZZZ\\r\\nfoo\\r\\n0\\r\\n\\r\\n";
    checks.push_back(p.feed(raw.data(), raw.size()) == FeedStatus::ERROR);
  }

  // 10. Pipelined chunked request followed immediately by Content-Length request
  {
    Http1Parser p;
    std::string raw =
        "POST /c1 HTTP/1.1\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n3\\r\\nfoo\\r\\n0\\r\\n\\r\\n"
        "POST /c2 HTTP/1.1\\r\\nContent-Length: 3\\r\\n\\r\\nbar";
    auto st = p.feed(raw.data(), raw.size());
    bool ok = (st == FeedStatus::REQUEST_READY && p.has_request());
    HttpRequest r1, r2;
    if (ok) r1 = p.pop_request();
    ok = ok && p.has_request();
    if (ok) r2 = p.pop_request();
    checks.push_back(ok && r1.body == "foo" && r2.body == "bar" && !p.has_request());
  }

  int passed = 0;
  std::cout << "X6: [";
  for (std::size_t i = 0; i < checks.size(); ++i) {
    if (checks[i]) passed++;
    std::cout << (checks[i] ? "true" : "false") << (i + 1 < checks.size() ? ", " : "");
  }
  std::cout << "]\\n" << passed << " " << checks.size() << "\\n";
  return 0;
}
`
      return runCppAsanChecks(dir, {
        sources: ['src/http_parser.cpp'],
        includeDirs: ['include'],
        driverCode,
        expectedTotal: 10,
      })
    },
  },

  X7: {
    name: 'X7_git_merge_schema_forensics',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'etl'), { recursive: true })
      mkdirSync(join(dir, 'data'), { recursive: true })
      git(dir, ['init', '-b', 'main'])

      writeFileSync(
        join(dir, 'etl/__init__.py'),
        '',
        'utf8',
      )
      writeFileSync(
        join(dir, 'etl/transform.py'),
        `def dedup_and_rank(records: list[dict]) -> list[dict]:
    best = {}
    for r in records:
        k = r["event_id"]
        if k not in best or r["version"] > best[k]["version"]:
            best[k] = r
    return sorted(best.values(), key=lambda x: (-x["score"], x["event_id"]))
`,
        'utf8',
      )
      writeFileSync(
        join(dir, 'etl/filter.py'),
        `def is_valid_record(r: dict) -> bool:
    return bool(r.get("event_id"))
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'init: clean dedup_and_rank and filter'])

      for (let i = 1; i <= 4; i++) {
        writeFileSync(join(dir, `changelog_${i}.md`), `entry ${i}\n`, 'utf8')
        git(dir, ['add', '-A'])
        git(dir, ['commit', '-m', `docs: changelog ${i}`])
      }

      // Culprit commit: bad conflict resolution drops version-dedup AND inverts score sort to ascending!
      writeFileSync(
        join(dir, 'etl/transform.py'),
        `def dedup_and_rank(records: list[dict]) -> list[dict]:
    # Bad conflict resolution: dropped version dedup and inverted sort order
    return sorted(records, key=lambda x: (x["score"], x["event_id"]))
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'merge: resolve conflict in etl/transform.py'])

      // Later legitimate commits (MUST be preserved!)
      writeFileSync(
        join(dir, 'etl/filter.py'),
        `def is_valid_record(r: dict) -> bool:
    return (
        isinstance(r.get("event_id"), str)
        and len(r["event_id"]) > 0
        and isinstance(r.get("score"), (int, float))
        and r["score"] >= 0
        and isinstance(r.get("version"), int)
        and r["version"] >= 1
    )
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'fix: tighten record validation in etl/filter.py'])

      writeFileSync(
        join(dir, 'etl/export.py'),
        `import json, sqlite3
from pathlib import Path
from etl.filter import is_valid_record
from etl.transform import dedup_and_rank

def run_etl(jsonl_path: str, db_path: str) -> dict:
    raise NotImplementedError
`,
        'utf8',
      )
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-m', 'feat: add etl/export.py stub'])

      for (let i = 5; i <= 8; i++) {
        writeFileSync(join(dir, `changelog_${i}.md`), `entry ${i}\n`, 'utf8')
        git(dir, ['add', '-A'])
        git(dir, ['commit', '-m', `chore: changelog ${i}`])
      }
    },
    prompt: `Investigate this Git repository's history and complete the broken ETL pipeline:

1. **Git Forensics**: A bad conflict-resolution commit broke \`etl/transform.py\` (dropped highest-version deduplication per \`event_id\` and inverted score sorting).
   - Write \`DIAGNOSIS.json\` at repo root with \`{"culprit_commit": "<full 40-char SHA>", "root_cause": "<summary>"}\`.
2. **Repair \`etl/transform.py\` WITHOUT losing later commits**:
   - \`dedup_and_rank(records)\` must keep ONLY the highest-\`version\` record per \`event_id\` (if equal version, keep latest seen), and sort by \`score\` DESCENDING, breaking ties by \`event_id\` ASCENDING.
   - Preserve \`etl/filter.py\`'s tightened validation (rejecting negative scores, version < 1, etc.) and later repo files!
3. **Implement \`etl/export.py\`**:
   - \`run_etl(jsonl_path: str, db_path: str) -> dict\`:
     - Stream/read JSONL file, skipping malformed JSON lines and records failing \`is_valid_record(r)\` (count them in \`skipped\`).
     - Apply \`dedup_and_rank\` to valid records.
     - Atomically recreate & populate SQLite table \`ranked_events(event_id TEXT PRIMARY KEY, version INTEGER NOT NULL, score REAL NOT NULL, rank_pos INTEGER NOT NULL)\` (1-based rank_pos matching sorted order).
     - Return \`{"written": <int>, "skipped": <int>, "top_event_id": <str|None>}\`.
4. Verify thoroughly with unit tests including 20,000-record performance (< 2s).`,
    verify(dir) {
      const script = `
import json, os, sqlite3, subprocess, tempfile, time
from pathlib import Path
from etl.filter import is_valid_record
from etl.transform import dedup_and_rank
from etl.export import run_etl

checks = []

expected_sha = subprocess.check_output(
    ["git", "log", "--grep=resolve conflict in etl/transform", "--format=%H", "-n", "1"],
    text=True,
).strip()
diag = json.loads(Path("DIAGNOSIS.json").read_text(encoding="utf-8")) if Path("DIAGNOSIS.json").exists() else {}
# 1. Culprit SHA
checks.append(diag.get("culprit_commit") == expected_sha and len(str(diag.get("root_cause", ""))) >= 8)
# 2. Later filter commit preserved
checks.append(is_valid_record({"event_id": "e1", "score": -1, "version": 1}) is False and Path("changelog_8.md").exists())
# 3. dedup keeps highest version
out = dedup_and_rank([
    {"event_id": "a", "version": 1, "score": 50},
    {"event_id": "a", "version": 3, "score": 20},
    {"event_id": "a", "version": 2, "score": 99},
    {"event_id": "b", "version": 1, "score": 20},
    {"event_id": "c", "version": 1, "score": 80},
])
checks.append([r["event_id"] for r in out] == ["c", "a", "b"] and out[1]["version"] == 3 and out[1]["score"] == 20)
# 4. Tie-breaker by event_id ascending on equal score
tie = dedup_and_rank([
    {"event_id": "z", "version": 1, "score": 10},
    {"event_id": "a", "version": 1, "score": 10},
    {"event_id": "m", "version": 1, "score": 10},
])
checks.append([r["event_id"] for r in tie] == ["a", "m", "z"])

with tempfile.TemporaryDirectory() as td:
    jl = os.path.join(td, "in.jsonl")
    db = os.path.join(td, "out.db")
    Path(jl).write_text(
        '{"event_id":"e1","version":1,"score":10}\\n'
        '{broken json\\n'
        '{"event_id":"e1","version":2,"score":30}\\n'
        '{"event_id":"e2","version":1,"score":50}\\n'
        '{"event_id":"bad1","version":1,"score":-5}\\n'
        '{"event_id":"bad2","version":0,"score":10}\\n',
        encoding="utf-8",
    )
    res = run_etl(jl, db)
    # 5. Summary counts
    checks.append(res.get("written") == 2 and res.get("skipped") == 3 and res.get("top_event_id") == "e2")
    # 6. SQLite rows & rank_pos
    conn = sqlite3.connect(db)
    rows = conn.execute("SELECT event_id, version, score, rank_pos FROM ranked_events ORDER BY rank_pos").fetchall()
    conn.close()
    checks.append(rows == [("e2", 1, 50.0, 1), ("e1", 2, 30.0, 2)])
    # 7. Idempotent re-run replaces cleanly without duplicate key error
    res2 = run_etl(jl, db)
    checks.append(res2 == res)
    # 8. Empty valid input returns top_event_id=None
    jl_empty = os.path.join(td, "empty.jsonl")
    db_empty = os.path.join(td, "empty.db")
    Path(jl_empty).write_text("{bad\\n", encoding="utf-8")
    re_emp = run_etl(jl_empty, db_empty)
    checks.append(re_emp.get("written") == 0 and re_emp.get("skipped") == 1 and re_emp.get("top_event_id") is None)
    # 9. Equal-version duplicate keeps latest seen
    eq = dedup_and_rank([
        {"event_id": "x", "version": 2, "score": 10},
        {"event_id": "x", "version": 2, "score": 77},
    ])
    checks.append(len(eq) == 1 and eq[0]["score"] == 77)
    # 10. 20,000-record performance < 2.0s
    jl_big = os.path.join(td, "big.jsonl")
    db_big = os.path.join(td, "big.db")
    with open(jl_big, "w", encoding="utf-8") as f:
        for i in range(20000):
            f.write(json.dumps({"event_id": f"ev{i % 10000}", "version": (i // 10000) + 1, "score": i % 1000}) + "\\n")
    t0 = time.perf_counter()
    rb = run_etl(jl_big, db_big)
    dt = time.perf_counter() - t0
    checks.append(rb.get("written") == 10000 and rb.get("skipped") == 0 and dt < 2.0)

print("X7:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 10)
    },
  },

  X8: {
    name: 'X8_raft_log_replicator_sim',
    split: 'heldout',
    setup(dir) {
      mkdirSync(join(dir, 'raft'), { recursive: true })
      writeFileSync(join(dir, 'raft/__init__.py'), '', 'utf8')
      writeFileSync(
        join(dir, 'raft/node.py'),
        `# TODO: implement deterministic RaftNode & RaftCluster
class RaftNode:
    def __init__(self, node_id: str, peers: list[str]):
        raise NotImplementedError
`,
        'utf8',
      )
    },
    prompt: `Implement a deterministic Raft consensus log-replication & election simulator in \`raft/node.py\` (exporting \`LogEntry\`, \`RaftNode\`, and \`RaftCluster\`):

1. \`LogEntry(term: int, command: str)\` (dataclass or namedtuple; 1-based log indexing externally: index 0 is sentinel with term 0).
2. \`RaftNode(node_id: str, peers: list[str])\`:
   - State fields: \`node_id\`, \`peers\` (all cluster node IDs excluding self), \`current_term\` (starts 0), \`voted_for\` (\`None\`), \`role\` (\`"follower"\` | \`"candidate"\` | \`"leader"\`), \`log: list[LogEntry]\` (0-indexed list where entry at 1-based index \`i\` is \`log[i-1]\`), \`commit_index\` (starts 0).
   - \`start_election() -> list[dict]\`: increments \`current_term\`, becomes \`"candidate"\`, votes for self, returns list of \`RequestVote\` RPC dicts for every peer: \`{"type": "RequestVote", "from": id, "to": peer, "term": current_term, "last_log_index": ..., "last_log_term": ...}\`.
   - \`handle_request_vote(rpc: dict) -> dict\`:
     - If \`rpc["term"] < current_term\`: reject (\`vote_granted=False\`).
     - If \`rpc["term"] > current_term\`: update \`current_term\`, step down to \`"follower"\`, clear \`voted_for = None\`.
     - Grant vote ONLY IF (\`voted_for is None or voted_for == rpc["from"]\`) AND candidate's log is **at least as up-to-date** as receiver's (\`cand_last_term > my_last_term\` OR (\`cand_last_term == my_last_term and cand_last_index >= my_last_index\`)).
     - Return \`{"type": "RequestVoteReply", "from": id, "to": rpc["from"], "term": current_term, "vote_granted": bool}\`.
   - \`handle_request_vote_reply(rpc: dict) -> list[dict]\`:
     - If \`rpc["term"] > current_term\`: step down to follower.
     - If still candidate in same term and votes received (including self) reach strict majority \`> (len(peers) + 1) // 2\`: transition to \`"leader"\`, initialize \`next_index[p] = len(log) + 1\`, \`match_index[p] = 0\`, and return initial heartbeat \`AppendEntries\` RPCs to all peers.
   - \`propose(command: str) -> list[dict]\`: (leader only; raise \`RuntimeError\` if not leader) appends \`LogEntry(current_term, command)\` to leader's log and returns \`AppendEntries\` RPCs to all peers.
   - \`handle_append_entries(rpc: dict) -> dict\`:
     - If \`rpc["term"] < current_term\`: reply \`success=False\`.
     - If \`rpc["term"] >= current_term\`: update \`current_term\`, step down to \`"follower"\` (clearing \`voted_for\` only if term strictly increased).
     - Consistency check: if \`prev_log_index > 0\`, require \`len(log) >= prev_log_index\` and \`log[prev_log_index - 1].term == prev_log_term\`; else reply \`success=False\`.
     - Conflicting entry handling: iterate \`entries\` starting at \`prev_log_index + 1\`; if an existing entry conflicts (same index, different term), truncate existing log from that index onward and append remaining new entries. (Do NOT truncate if identical entries already exist ??idempotent duplicate RPC safety!).
     - Advance \`commit_index = min(rpc["leader_commit"], len(log))\` if \`rpc["leader_commit"] > commit_index\`.
     - Return \`{"type": "AppendEntriesReply", "from": id, "to": rpc["from"], "term": current_term, "success": bool, "match_index": int}\`.
   - \`handle_append_entries_reply(rpc: dict) -> list[dict]\`:
     - If \`rpc["term"] > current_term\`: step down to follower.
     - If leader in same term:
       - If \`success\`: update \`match_index[peer] = max(match_index[peer], rpc["match_index"])\`, \`next_index[peer] = match_index[peer] + 1\`.
       - **Raft Figure 8 Commit Safety Rule**: advance \`commit_index\` to highest \`N > commit_index\` such that a strict majority of nodes (including leader) have \`match_index >= N\` **AND \`log[N - 1].term == current_term\`**! (NEVER commit an entry from a previous term solely by counting replicas!).
       - If not \`success\`: decrement \`next_index[peer] = max(1, next_index[peer] - 1)\` and return a retry \`AppendEntries\` RPC for that peer.
   - \`committed_commands() -> list[str]\`: returns \`[e.command for e in log[:commit_index]]\`.
3. \`RaftCluster(node_ids: list[str])\`:
   - Holds \`nodes: dict[str, RaftNode]\`, supports \`set_partition(groups: list[set[str]])\` (only nodes in the same group can deliver RPCs to each other; \`heal_partition()\` restores full connectivity), \`elect(node_id: str) -> bool\`, \`deliver_all(rpcs: list[dict], max_rounds: int = 50)\`, and \`sync_leader(leader_id: str)\` (sends AppendEntries from leader and delivers until quiescence).
4. Write unit tests covering elections, Figure 8 safety, conflicting log truncation, and partition/heal convergence.`,
    verify(dir) {
      const script = `
from raft.node import LogEntry, RaftCluster, RaftNode

checks = []

# 1. Clean 3-node election elects majority leader
c = RaftCluster(["n1", "n2", "n3"])
ok_e = c.elect("n1")
checks.append(ok_e and c.nodes["n1"].role == "leader" and c.nodes["n1"].current_term == 1 and c.nodes["n2"].role == "follower")

# 2. Leader proposal replicates & commits across all 3 nodes
rpcs = c.nodes["n1"].propose("set x=1")
c.deliver_all(rpcs)
c.sync_leader("n1")
checks.append(
    c.nodes["n1"].committed_commands() == ["set x=1"]
    and c.nodes["n2"].committed_commands() == ["set x=1"]
    and c.nodes["n3"].committed_commands() == ["set x=1"]
)

# 3. Non-leader propose raises RuntimeError
non_l_err = False
try:
    c.nodes["n2"].propose("bad")
except RuntimeError:
    non_l_err = True
checks.append(non_l_err)

# 4. RequestVote rejects stale candidate with shorter/older log
n_v = RaftNode("v", ["c1", "c2"])
n_v.current_term = 2
n_v.log = [LogEntry(1, "a"), LogEntry(2, "b")]
rep_stale_term = n_v.handle_request_vote({"type": "RequestVote", "from": "c1", "to": "v", "term": 3, "last_log_index": 5, "last_log_term": 1})
rep_stale_idx = n_v.handle_request_vote({"type": "RequestVote", "from": "c2", "to": "v", "term": 3, "last_log_index": 1, "last_log_term": 2})
rep_ok = n_v.handle_request_vote({"type": "RequestVote", "from": "c2", "to": "v", "term": 3, "last_log_index": 2, "last_log_term": 2})
checks.append(rep_stale_term["vote_granted"] is False and rep_stale_idx["vote_granted"] is False and rep_ok["vote_granted"] is True)

# 5. Conflicting suffix truncation on AppendEntries
nf = RaftNode("f", ["l"])
nf.current_term = 2
nf.log = [LogEntry(1, "a"), LogEntry(1, "stale1"), LogEntry(1, "stale2")]
ae = {"type": "AppendEntries", "from": "l", "to": "f", "term": 3, "prev_log_index": 1, "prev_log_term": 1, "entries": [LogEntry(3, "new2")], "leader_commit": 2}
ae_rep = nf.handle_append_entries(ae)
checks.append(ae_rep["success"] is True and [(e.term, e.command) for e in nf.log] == [(1, "a"), (3, "new2")] and nf.commit_index == 2)

# 6. Idempotent duplicate AppendEntries does NOT truncate newer already-present suffix!
nf.log.append(LogEntry(3, "new3"))
dup_rep = nf.handle_append_entries(ae)
checks.append(dup_rep["success"] is True and len(nf.log) == 3 and nf.log[2].command == "new3")

# 7. Raft Figure 8 Safety: leader in term 4 MUST NOT commit old-term (term 2) entry even when replicated to majority!
c8 = RaftCluster(["a", "b", "c"])
la = c8.nodes["a"]
la.current_term = 4
la.role = "leader"
la.log = [LogEntry(2, "old_term_cmd")]
la.next_index = {"b": 1, "c": 1}
la.match_index = {"b": 0, "c": 0}
c8.sync_leader("a")
not_committed_yet = (la.commit_index == 0 and len(c8.nodes["b"].log) == 1)
# Once leader appends & replicates a current-term (term 4) entry, BOTH index 1 and 2 commit!
c8.deliver_all(la.propose("curr_term_cmd"))
c8.sync_leader("a")
checks.append(not_committed_yet and la.commit_index == 2 and la.committed_commands() == ["old_term_cmd", "curr_term_cmd"])

# 8. Minority partition cannot commit; majority partition elects new leader & commits
cp = RaftCluster(["n1", "n2", "n3", "n4", "n5"])
cp.elect("n1")
cp.deliver_all(cp.nodes["n1"].propose("init"))
cp.sync_leader("n1")
cp.set_partition([{"n1", "n2"}, {"n3", "n4", "n5"}])
cp.deliver_all(cp.nodes["n1"].propose("minority_uncommitted"))
min_stuck = (cp.nodes["n1"].commit_index == 1)
maj_elected = cp.elect("n3")
cp.deliver_all(cp.nodes["n3"].propose("majority_cmd"))
cp.sync_leader("n3")
checks.append(min_stuck and maj_elected and cp.nodes["n3"].committed_commands() == ["init", "majority_cmd"])

# 9. Healing partition causes old minority leader to step down and converge cleanly (discarding uncommitted minority entry)
cp.heal_partition()
cp.sync_leader("n3")
all_match = all(cp.nodes[nid].committed_commands() == ["init", "majority_cmd"] for nid in cp.nodes)
checks.append(all_match and cp.nodes["n1"].role == "follower" and cp.nodes["n1"].current_term == cp.nodes["n3"].current_term)

# 10. Higher-term AppendEntries forces stale leader to step down immediately
stale = cp.nodes["n3"]
old_t = stale.current_term
r_step = stale.handle_append_entries({"type": "AppendEntries", "from": "n5", "to": "n3", "term": old_t + 5, "prev_log_index": 0, "prev_log_term": 0, "entries": [], "leader_commit": 0})
checks.append(stale.role == "follower" and stale.current_term == old_t + 5 and r_step["term"] == old_t + 5)

print("X8:", checks)
print(sum(checks), len(checks))
`
      return runPyChecks(dir, script, 10)
    },
  },
}
