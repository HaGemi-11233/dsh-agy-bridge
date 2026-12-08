#!/usr/bin/env node
// P0-A 配套基准：等待层排队定责（仅在宿主机手动跑，不进单测）。
//
// 目的：把「3 个分块各等一次」与「一次工具调用并发等 3 路」放在**同一固定延时 mock worker**
// 上对照，量出纯排队层叠加的耗时，从而定责「慢」发生在排队层还是 worker 执行层。
//
// 纪律：本脚本不 import child_process / spawn / execFile，不联网、不写文件；
// 全部为内存 mock + 单调时钟（performance.now），因此可在任何沙箱里安全执行。
//
// 用法：
//   node scripts/bench-wait-queue.mjs
//   node scripts/bench-wait-queue.mjs --delays 50,150,300 --rounds 5 --json

import { performance } from 'node:perf_hooks';

const DEFAULT_DELAYS = [50, 150, 300];
const DEFAULT_ROUNDS = 3;

function parseArgs(argv) {
  const out = { delays: DEFAULT_DELAYS.slice(), rounds: DEFAULT_ROUNDS, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      out.json = true;
    } else if (arg === '--delays') {
      const raw = String(argv[++i] || '');
      const parsed = raw
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      if (parsed.length > 0) out.delays = parsed;
    } else if (arg === '--rounds') {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.rounds = Math.min(50, Math.floor(n));
    }
  }
  return out;
}

const nowMono = () => performance.now();
const round1 = (n) => Number(Number(n).toFixed(1));

/**
 * 固定延时的 mock worker：到点即视为「回复已生成」。
 * 计时**从每次等待真正开始**算起（不是从构造时），否则串行场景里后续几路的 deadline
 * 会在前一路等待期间先后过期，量出的串行耗时退化成「最大延时」，对照失效。
 */
function makeMockWorker(delayMs) {
  return {
    delayMs,
    /** 轮询到点；pollMs 模拟真实 wait 的轮询粒度。 */
    async waitForReply({ pollMs = 5 } = {}) {
      const readyAt = nowMono() + delayMs;
      for (;;) {
        const remaining = readyAt - nowMono();
        if (remaining <= 0) return { delayMs, readyAt };
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
      }
    },
  };
}

/** 场景 A：3 路各自独立等待（串行）——每次调用都从零开始排队。 */
async function runSequential(workers, options) {
  const started = nowMono();
  const results = [];
  for (const worker of workers) {
    results.push(await worker.waitForReply(options));
  }
  return { elapsedMs: nowMono() - started, results };
}

/** 场景 B：一次工具调用内并发等待——总耗时受最慢一路限制。 */
async function runConcurrent(workers, options) {
  const started = nowMono();
  const results = await Promise.all(workers.map((worker) => worker.waitForReply(options)));
  return { elapsedMs: nowMono() - started, results };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rounds = [];
  for (let round = 0; round < args.rounds; round += 1) {
    // 每轮重建 worker，避免上一轮的 readyAt 已经过期导致耗时为 0。
    const workersA = args.delays.map((d) => makeMockWorker(d));
    const seq = await runSequential(workersA, { pollMs: 5 });
    const workersB = args.delays.map((d) => makeMockWorker(d));
    const con = await runConcurrent(workersB, { pollMs: 5 });
    rounds.push({
      round: round + 1,
      sequentialMs: round1(seq.elapsedMs),
      concurrentMs: round1(con.elapsedMs),
      savedMs: round1(seq.elapsedMs - con.elapsedMs),
    });
  }

  const avg = (pick) => round1(rounds.reduce((sum, r) => sum + r[pick], 0) / rounds.length);
  const totalDelay = args.delays.reduce((a, b) => a + b, 0);
  const maxDelay = Math.max(...args.delays);
  const avgSequential = avg('sequentialMs');
  const avgConcurrent = avg('concurrentMs');
  const savedPct = avgSequential > 0 ? round1(((avgSequential - avgConcurrent) / avgSequential) * 100) : 0;

  const summary = {
    scenario: 'wait-queue-attribution',
    delaysMs: args.delays,
    rounds: args.rounds,
    workerTotalDelayMs: totalDelay,
    workerMaxDelayMs: maxDelay,
    avgSequentialMs: avgSequential,
    avgConcurrentMs: avgConcurrent,
    queueLayerMs: round1(avgSequential - avgConcurrent),
    savedPct,
    // 理论值：串行 ≈ 各延时之和，并发 ≈ 最大延时。偏差即排队/调度开销。
    theoreticalSequentialMs: totalDelay,
    theoreticalConcurrentMs: maxDelay,
    sequentialOverheadMs: round1(avgSequential - totalDelay),
    concurrentOverheadMs: round1(avgConcurrent - maxDelay),
    verdict:
      avgSequential - avgConcurrent > maxDelay * 0.5
        ? 'serial-wait-multiplies-latency'
        : 'concurrency-not-the-bottleneck',
    rounds_detail: rounds,
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  const lines = [
    '=== dsh-agy-bridge wait-queue bench (P0-A) ===',
    `delays(ms)      : ${args.delays.join(' / ')}  (rounds: ${args.rounds})`,
    `worker 理论耗时 : 串行 ${totalDelay} ms / 并发 ${maxDelay} ms`,
    `A 3× 独立等待   : ${avgSequential} ms`,
    `B 单工具并发    : ${avgConcurrent} ms`,
    `排队层净差      : ${summary.queueLayerMs} ms (${savedPct}%)`,
    `相对理论偏差    : 串行 +${summary.sequentialOverheadMs} ms / 并发 +${summary.concurrentOverheadMs} ms`,
    `结论            : ${
      summary.verdict === 'serial-wait-multiplies-latency'
        ? '独立等待把 N 路延时线性叠加 —— 瓶颈在排队层，应改用单工具并发（P1-A）。'
        : '并发与串行差异不显著 —— 瓶颈不在排队层，查 worker 执行时间与首轮预算。'
    }`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

main().catch((err) => {
  process.stderr.write(`bench failed: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
