#!/usr/bin/env node
// Wave 2 · Chunk P1-B 对照实验汇总器（仅在宿主机手动跑，不进单测）。
//
// 目的：把对照 1（等待机制：3× 独立 dsh_wait vs 1× 批量 dsh_wait(mode="all")）与
// 对照 2（上下文冷切：原会话续跑 vs 预算前置落盘 + 新会话读原文契约）的原始记录，
// 汇总成统一 4 项硬指标的对比表：
//   1. 最终收齐时间（首包 vs 全量收齐）
//   2. 遗漏 / 重复回收数
//   3. 门禁返工次数与回归/遗漏数
//   4. 主控未缓存输入与缓存读取量（拆开冷启动与后续累计）
//
// 纪律：不 import child_process / spawn / execFile，不联网；只有显式 `--out` 才写文件。
// 不预设节流比例：只报实测差值，结论由人判断。
//
// 用法：
//   node scripts/bench-wave2-ab.mjs --mock              # 内置演示数据（无输入文件时可用）
//   node scripts/bench-wave2-ab.mjs --input <file|dir>  # 读对照实验 JSON
//   node scripts/bench-wave2-ab.mjs --input <dir> --json
//   node scripts/bench-wave2-ab.mjs --mock --out build/wave2-ab.json
//
// 输入格式（单文件 / 目录下的 *.json 均可；数组、{experiments:[]}、{records:[]} 都认）：
//   {
//     "experimentId": "w2-c1-seq",       // 可选，缺省用文件名 + 序号
//     "arm": "legacy",                    // legacy / batch / same-session / cold-switch …
//     "kind": "wait-mechanism",           // wait-mechanism / context-coldswitch
//     "budgetSec": 200,                   // 可选：首轮预算
//     "chunks": 3,                        // 可选：分块数
//     "timing":  { "firstReplyMs": 61200, "allCollectedMs": 187400 },
//     "collection": { "expected": 3, "collected": 3, "missed": 1, "duplicated": 1 },
//     "gate":    { "reworkRounds": 2, "regressions": 1, "missedFindings": 1 },
//     "context": {
//       "coldStart":  { "uncachedInputChars": 18400, "cachedReadChars": 1200 },
//       "subsequent": { "uncachedInputChars": 9600,  "cachedReadChars": 4300 }
//     }
//   }
//
// 兼容 `scripts/bench-wait-queue.mjs --json` 的输出（scenario=wait-queue-attribution）：
// 自动展开成 legacy（avgSequentialMs）/ batch（avgConcurrentMs）两条派生记录。

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SCHEMA_VERSION = 1;
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'out', 'dist']);

function parseArgs(argv) {
  const out = { mock: false, json: false, input: null, out: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mock') out.mock = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--input' || arg === '-i') out.input = argv[++i] || null;
    else if (arg === '--out' || arg === '-o') out.out = argv[++i] || null;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

/* ------------------------------ 读取输入 ------------------------------ */

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function collectJsonFiles(path, depth = 0, acc = []) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return acc;
  }
  if (st.isFile()) {
    if (path.toLowerCase().endsWith('.json')) acc.push(path);
    return acc;
  }
  if (!st.isDirectory() || depth > 1) return acc;
  let entries = [];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) collectJsonFiles(child, depth + 1, acc);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) acc.push(child);
  }
  return acc;
}

function loadRawRecords(input) {
  const files = collectJsonFiles(resolve(input));
  const raw = [];
  for (const file of files) {
    const parsed = readJsonFile(file);
    if (parsed !== null) raw.push({ __file: file, value: parsed });
  }
  return raw;
}

/** P0-A 排队基准 → 两条派生记录（首包取理论并发下界，表格里带 ~ 标记）。 */
function fromWaitQueueBench(parsed, file) {
  const chunks = Array.isArray(parsed.delaysMs) ? parsed.delaysMs.length : null;
  const lowerBound = Number(parsed.theoreticalConcurrentMs);
  const firstReplyMs = Number.isFinite(lowerBound) ? lowerBound : null;
  const base = {
    kind: 'wait-mechanism',
    budgetSec: null,
    chunks,
    derived: true,
    notes: '派生自 bench-wait-queue.mjs；首包取理论并发下界',
  };
  return [
    {
      ...base,
      experimentId: `wait-queue:${file ? file.split(/[\\/]/).pop() : 'inline'}:legacy`,
      arm: 'legacy',
      timing: { firstReplyMs, allCollectedMs: numOrNull(parsed.avgSequentialMs) },
    },
    {
      ...base,
      experimentId: `wait-queue:${file ? file.split(/[\\/]/).pop() : 'inline'}:batch`,
      arm: 'batch',
      timing: { firstReplyMs, allCollectedMs: numOrNull(parsed.avgConcurrentMs) },
    },
  ];
}

function expandRaw(entry) {
  const parsed = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry;
  const file = entry && typeof entry === 'object' && '__file' in entry ? entry.__file : null;

  if (Array.isArray(parsed)) return parsed.flatMap((item) => expandRaw(item));
  if (!parsed || typeof parsed !== 'object') return [];

  if (parsed.scenario === 'wait-queue-attribution') return fromWaitQueueBench(parsed, file);
  if (Array.isArray(parsed.experiments)) return parsed.experiments.flatMap((item) => expandRaw(item));
  if (Array.isArray(parsed.records)) return parsed.records.flatMap((item) => expandRaw(item));
  if (Array.isArray(parsed.runs)) return parsed.runs.flatMap((item) => expandRaw(item));
  return [parsed];
}

/* ------------------------------ 归一化 ------------------------------ */

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined || v === null || v === '') continue;
    return v;
  }
  return null;
}

function pickNum(obj, keys) {
  return numOrNull(pick(obj, keys));
}

function normalizeRecord(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const timing = raw.timing && typeof raw.timing === 'object' ? raw.timing : {};
  const collection = raw.collection && typeof raw.collection === 'object' ? raw.collection : {};
  const gate = raw.gate && typeof raw.gate === 'object' ? raw.gate : {};
  const context = raw.context && typeof raw.context === 'object' ? raw.context : {};
  const cold = context.coldStart && typeof context.coldStart === 'object' ? context.coldStart : raw.coldStart || {};
  const subsequent =
    context.subsequent && typeof context.subsequent === 'object' ? context.subsequent : raw.subsequent || {};

  const expected = pickNum(collection, ['expected', 'expectedChunks']) ?? pickNum(raw, ['expected', 'expectedChunks']);
  const collected =
    pickNum(collection, ['collected', 'received']) ?? pickNum(raw, ['collected', 'received']);
  const missed = pickNum(collection, ['missed', 'missedCount']) ?? pickNum(raw, ['missed']);
  const duplicated =
    pickNum(collection, ['duplicated', 'duplicates', 'duplicateCount']) ?? pickNum(raw, ['duplicated', 'duplicates']);

  return {
    experimentId: String(pick(raw, ['experimentId', 'id', 'name']) || `record-${index + 1}`),
    arm: String(pick(raw, ['arm', 'group', 'variant']) || 'unspecified'),
    kind: String(pick(raw, ['kind', 'scenario', 'experimentType']) || 'unknown'),
    budgetSec: pickNum(raw, ['budgetSec', 'budget', 'budgetSeconds']),
    chunks: pickNum(raw, ['chunks', 'chunkCount']),
    derived: raw.derived === true,
    notes: typeof raw.notes === 'string' ? raw.notes : null,
    timing: {
      firstReplyMs: pickNum(timing, ['firstReplyMs', 'firstPacketMs', 'firstMs']) ?? pickNum(raw, ['firstReplyMs']),
      allCollectedMs:
        pickNum(timing, ['allCollectedMs', 'allMs', 'totalMs', 'elapsedMs']) ?? pickNum(raw, ['allCollectedMs']),
    },
    collection: {
      expected,
      collected,
      missed,
      duplicated,
    },
    gate: {
      reworkRounds: pickNum(gate, ['reworkRounds', 'rework', 'reworkCount']) ?? pickNum(raw, ['reworkRounds']),
      regressions: pickNum(gate, ['regressions', 'regressionCount', 'regressionsCount']) ?? pickNum(raw, ['regressions']),
      missedFindings:
        pickNum(gate, ['missedFindings', 'missed', 'misses', 'missedCount']) ?? pickNum(raw, ['missedFindings']),
    },
    context: {
      coldStart: {
        uncachedInputChars:
          pickNum(cold, ['uncachedInputChars', 'uncachedInput', 'inputChars', 'uncached']) ?? null,
        cachedReadChars: pickNum(cold, ['cachedReadChars', 'cachedRead', 'cached', 'cacheReadChars']) ?? null,
      },
      subsequent: {
        uncachedInputChars:
          pickNum(subsequent, ['uncachedInputChars', 'uncachedInput', 'inputChars', 'uncached']) ?? null,
        cachedReadChars:
          pickNum(subsequent, ['cachedReadChars', 'cachedRead', 'cached', 'cacheReadChars']) ?? null,
      },
    },
  };
}

/* ------------------------------ 演示数据 ------------------------------ */

function mockRecords() {
  return [
    // 对照 1：等待机制（200s 首轮预算，3 分块）
    {
      experimentId: 'w2-c1:seq-3x',
      arm: 'legacy',
      kind: 'wait-mechanism',
      budgetSec: 200,
      chunks: 3,
      timing: { firstReplyMs: 61200, allCollectedMs: 187400 },
      collection: { expected: 3, collected: 3, missed: 1, duplicated: 1 },
      gate: { reworkRounds: 2, regressions: 1, missedFindings: 1 },
      context: {
        coldStart: { uncachedInputChars: 18400, cachedReadChars: 1200 },
        subsequent: { uncachedInputChars: 9600, cachedReadChars: 4300 },
      },
      notes: '演示数值：三次独立 dsh_wait',
    },
    {
      experimentId: 'w2-c1:batch-all',
      arm: 'batch',
      kind: 'wait-mechanism',
      budgetSec: 200,
      chunks: 3,
      timing: { firstReplyMs: 60800, allCollectedMs: 64900 },
      collection: { expected: 3, collected: 3, missed: 0, duplicated: 0 },
      gate: { reworkRounds: 0, regressions: 0, missedFindings: 0 },
      context: {
        coldStart: { uncachedInputChars: 18600, cachedReadChars: 1200 },
        subsequent: { uncachedInputChars: 3900, cachedReadChars: 9800 },
      },
      notes: '演示数值：一次 dsh_wait({ targets, mode: "all" })',
    },
    // 对照 2：上下文冷切（同模型）
    {
      experimentId: 'w2-c2:same-session',
      arm: 'same-session',
      kind: 'context-coldswitch',
      budgetSec: 200,
      chunks: 3,
      timing: { firstReplyMs: 12000, allCollectedMs: 168000 },
      collection: { expected: 3, collected: 3, missed: 0, duplicated: 2 },
      gate: { reworkRounds: 1, regressions: 1, missedFindings: 0 },
      context: {
        coldStart: { uncachedInputChars: 44800, cachedReadChars: 8000 },
        subsequent: { uncachedInputChars: 21600, cachedReadChars: 34000 },
      },
      notes: '演示数值：原会话续跑',
    },
    {
      experimentId: 'w2-c2:cold-switch',
      arm: 'cold-switch',
      kind: 'context-coldswitch',
      budgetSec: 200,
      chunks: 3,
      timing: { firstReplyMs: 9500, allCollectedMs: 152000 },
      collection: { expected: 3, collected: 3, missed: 0, duplicated: 0 },
      gate: { reworkRounds: 0, regressions: 0, missedFindings: 0 },
      context: {
        coldStart: { uncachedInputChars: 15200, cachedReadChars: 1600 },
        subsequent: { uncachedInputChars: 6400, cachedReadChars: 18900 },
      },
      notes: '演示数值：预算前置落盘 runId + 新会话读原文契约',
    },
  ];
}

/* ------------------------------ 指标组装 ------------------------------ */

const round1 = (n) => Number(Number(n).toFixed(1));

function sumOf(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
}

function meanOf(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  if (!nums.length) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function hitRate(cached, uncached) {
  if (!Number.isFinite(cached) || !Number.isFinite(uncached)) return null;
  const total = cached + uncached;
  if (total <= 0) return null;
  return (cached / total) * 100;
}

function buildMetrics(records) {
  const collectTime = records.map((r) => ({
    experimentId: r.experimentId,
    arm: r.arm,
    kind: r.kind,
    chunks: r.chunks,
    budgetSec: r.budgetSec,
    firstReplyMs: r.timing.firstReplyMs,
    allCollectedMs: r.timing.allCollectedMs,
    tailMs:
      Number.isFinite(r.timing.allCollectedMs) && Number.isFinite(r.timing.firstReplyMs)
        ? r.timing.allCollectedMs - r.timing.firstReplyMs
        : null,
    derived: r.derived,
  }));

  const integrity = records.map((r) => ({
    experimentId: r.experimentId,
    arm: r.arm,
    kind: r.kind,
    expected: r.collection.expected,
    collected: r.collection.collected,
    missed: r.collection.missed,
    duplicated: r.collection.duplicated,
    defects:
      Number.isFinite(r.collection.missed) && Number.isFinite(r.collection.duplicated)
        ? r.collection.missed + r.collection.duplicated
        : null,
  }));

  const gateRework = records.map((r) => ({
    experimentId: r.experimentId,
    arm: r.arm,
    kind: r.kind,
    reworkRounds: r.gate.reworkRounds,
    regressions: r.gate.regressions,
    missedFindings: r.gate.missedFindings,
    defects:
      Number.isFinite(r.gate.regressions) && Number.isFinite(r.gate.missedFindings)
        ? r.gate.regressions + r.gate.missedFindings
        : null,
  }));

  const context = records.map((r) => {
    const coldUncached = r.context.coldStart.uncachedInputChars;
    const coldCached = r.context.coldStart.cachedReadChars;
    const subUncached = r.context.subsequent.uncachedInputChars;
    const subCached = r.context.subsequent.cachedReadChars;
    return {
      experimentId: r.experimentId,
      arm: r.arm,
      kind: r.kind,
      coldUncached,
      coldCached,
      coldHitRate: hitRate(coldCached, coldUncached),
      subUncached,
      subCached,
      subHitRate: hitRate(subCached, subUncached),
      totalUncached:
        Number.isFinite(coldUncached) || Number.isFinite(subUncached)
          ? (coldUncached || 0) + (subUncached || 0)
          : null,
      totalCached:
        Number.isFinite(coldCached) || Number.isFinite(subCached)
          ? (coldCached || 0) + (subCached || 0)
          : null,
    };
  });

  return { collectTime, integrity, gateRework, context };
}

function aggregateByArm(records) {
  const arms = [];
  const seen = new Map();
  for (const r of records) {
    if (!seen.has(r.arm)) {
      seen.set(r.arm, []);
      arms.push(r.arm);
    }
    seen.get(r.arm).push(r);
  }
  const out = {};
  for (const arm of arms) {
    const group = seen.get(arm);
    const coldU = sumOf(group.map((r) => r.context.coldStart.uncachedInputChars));
    const coldC = sumOf(group.map((r) => r.context.coldStart.cachedReadChars));
    const subU = sumOf(group.map((r) => r.context.subsequent.uncachedInputChars));
    const subC = sumOf(group.map((r) => r.context.subsequent.cachedReadChars));
    out[arm] = {
      arm,
      records: group.length,
      firstReplyMsAvg: meanOf(group.map((r) => r.timing.firstReplyMs)),
      allCollectedMsAvg: meanOf(group.map((r) => r.timing.allCollectedMs)),
      missedSum: sumOf(group.map((r) => r.collection.missed)),
      duplicatedSum: sumOf(group.map((r) => r.collection.duplicated)),
      reworkSum: sumOf(group.map((r) => r.gate.reworkRounds)),
      regressionsSum: sumOf(group.map((r) => r.gate.regressions)),
      missedFindingsSum: sumOf(group.map((r) => r.gate.missedFindings)),
      coldUncachedSum: coldU,
      coldCachedSum: coldC,
      subseqUncachedSum: subU,
      subseqCachedSum: subC,
      coldHitRate: hitRate(coldC, coldU),
      subseqHitRate: hitRate(subC, subU),
      totalUncachedSum: coldU === null && subU === null ? null : (coldU || 0) + (subU || 0),
      totalCachedSum: coldC === null && subC === null ? null : (coldC || 0) + (subC || 0),
    };
  }
  return out;
}

/* ------------------------------ 渲染 ------------------------------ */

function displayWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const c = ch.codePointAt(0);
    const wide =
      c >= 0x1100 &&
      (c <= 0x115f ||
        (c >= 0x2e80 && c <= 0xa4cf) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe6f) ||
        (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6));
    width += wide ? 2 : 1;
  }
  return width;
}

function padCell(text, width) {
  const s = String(text);
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

function renderTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((row) => displayWidth(row[i] ?? ''))),
  );
  const line = (cells) => `| ${cells.map((cell, i) => padCell(cell ?? '', widths[i])).join(' | ')} |`;
  const sep = `| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`;
  return [line(headers), sep, ...rows.map(line)].join('\n');
}

const DASH = '—';

function fmtMs(value) {
  if (!Number.isFinite(value)) return DASH;
  return `${round1(value)}`;
}

function fmtInt(value) {
  if (!Number.isFinite(value)) return DASH;
  return String(Math.round(value));
}

function fmtGrouped(value) {
  if (!Number.isFinite(value)) return DASH;
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtPct(value) {
  if (!Number.isFinite(value)) return DASH;
  return `${round1(value)}%`;
}

function fmtSigned(value) {
  if (!Number.isFinite(value)) return DASH;
  return value > 0 ? `+${round1(value)}` : String(round1(value));
}

function metricNote(record) {
  return record.derived ? '~' : '';
}

function renderReport(payload) {
  const { metrics, aggregate, source, arms, warnings } = payload;
  const lines = [];
  lines.push('=== Wave 2 对照实验汇总（P1-B） ===');
  lines.push(`数据源 : ${source.label}${source.records ? ` · ${source.records} 条记录` : ''}`);
  lines.push(`组别   : ${arms.length ? arms.join(' / ') : '(空)'}`);
  if (warnings.length) {
    lines.push('提醒   :');
    for (const w of warnings) lines.push(`  - ${w}`);
  }
  lines.push('');

  lines.push('指标 1 · 最终收齐时间（首包 vs 全量收齐，ms）');
  lines.push(
    renderTable(
      ['实验', '组别', '类型', '分块', '首包', '全量收齐', '首包后尾延迟'],
      metrics.collectTime.map((row) => [
        `${row.experimentId}${metricNote(row)}`,
        row.arm,
        row.kind,
        fmtInt(row.chunks),
        fmtMs(row.firstReplyMs),
        fmtMs(row.allCollectedMs),
        fmtMs(row.tailMs),
      ]),
    ),
  );
  lines.push('');

  lines.push('指标 2 · 遗漏 / 重复回收数');
  lines.push(
    renderTable(
      ['实验', '组别', '应收', '实收', '遗漏', '重复', '合计缺陷'],
      metrics.integrity.map((row) => [
        row.experimentId,
        row.arm,
        fmtInt(row.expected),
        fmtInt(row.collected),
        fmtInt(row.missed),
        fmtInt(row.duplicated),
        fmtInt(row.defects),
      ]),
    ),
  );
  lines.push('');

  lines.push('指标 3 · 门禁返工次数与回归 / 遗漏数');
  lines.push(
    renderTable(
      ['实验', '组别', '返工轮次', '回归', '漏检', '缺陷合计'],
      metrics.gateRework.map((row) => [
        row.experimentId,
        row.arm,
        fmtInt(row.reworkRounds),
        fmtInt(row.regressions),
        fmtInt(row.missedFindings),
        fmtInt(row.defects),
      ]),
    ),
  );
  lines.push('');

  lines.push('指标 4 · 主控未缓存输入与缓存读取（字符；冷启动 / 后续累计分开）');
  lines.push(
    renderTable(
      ['实验', '组别', '冷启动未缓存', '冷启动缓存读', '冷启动命中', '后续未缓存', '后续缓存读', '后续命中', '全量未缓存'],
      metrics.context.map((row) => [
        row.experimentId,
        row.arm,
        fmtGrouped(row.coldUncached),
        fmtGrouped(row.coldCached),
        fmtPct(row.coldHitRate),
        fmtGrouped(row.subUncached),
        fmtGrouped(row.subCached),
        fmtPct(row.subHitRate),
        fmtGrouped(row.totalUncached),
      ]),
    ),
  );
  lines.push('');

  lines.push('按组别汇总（求和为累计量，时间取均值）');
  lines.push(
    renderTable(
      ['组别', '记录', '首包均值', '收齐均值', '遗漏', '重复', '返工', '回归+漏检', '冷启动未缓存', '后续未缓存', '后续命中'],
      arms.map((arm) => {
        const a = aggregate[arm];
        return [
          arm,
          fmtInt(a.records),
          fmtMs(a.firstReplyMsAvg),
          fmtMs(a.allCollectedMsAvg),
          fmtInt(a.missedSum),
          fmtInt(a.duplicatedSum),
          fmtInt(a.reworkSum),
          Number.isFinite(a.regressionsSum) || Number.isFinite(a.missedFindingsSum)
            ? fmtInt((a.regressionsSum || 0) + (a.missedFindingsSum || 0))
            : DASH,
          fmtGrouped(a.coldUncachedSum),
          fmtGrouped(a.subseqUncachedSum),
          fmtPct(a.subseqHitRate),
        ];
      }),
    ),
  );

  if (payload.deltas.length) {
    for (const d of payload.deltas) {
      lines.push('');
      lines.push(`差值 · ${d.group}（${d.to} 相对 ${d.from}；负值=更少/更快）`);
      const f = d.fields;
      lines.push(
        renderTable(
          ['指标', '差值', '变化率'],
          [
            ['首包均值(ms)', fmtSigned(f.firstReplyMsAvg), fmtPct(f.firstReplyMsPct)],
            ['收齐均值(ms)', fmtSigned(f.allCollectedMsAvg), fmtPct(f.allCollectedMsPct)],
            ['遗漏数', fmtSigned(f.missedSum), fmtPct(f.missedPct)],
            ['重复数', fmtSigned(f.duplicatedSum), fmtPct(f.duplicatedPct)],
            ['门禁返工', fmtSigned(f.reworkSum), fmtPct(f.reworkPct)],
            ['回归+漏检', fmtSigned(f.gateDefects), fmtPct(f.gateDefectsPct)],
            ['冷启动未缓存', fmtSigned(f.coldUncachedSum), fmtPct(f.coldUncachedPct)],
            ['后续累计未缓存', fmtSigned(f.subseqUncachedSum), fmtPct(f.subseqUncachedPct)],
            ['后续累计缓存读', fmtSigned(f.subseqCachedSum), fmtPct(f.subseqCachedPct)],
          ],
        ),
      );
    }
    lines.push('');
    lines.push('说明：差值为实测记录直接相减，脚本不预设任何节流比例；分母为 0 时变化率记 —。');
  }

  return `${lines.join('\n')}\n`;
}

function buildDelta(aggregate, arms, groupLabel) {
  if (arms.length !== 2) return null;
  const [from, to] = arms;
  const a = aggregate[from];
  const b = aggregate[to];
  const pct = (base, next) =>
    Number.isFinite(base) && Number.isFinite(next) && base !== 0 ? ((next - base) / base) * 100 : null;
  const diff = (base, next) => (Number.isFinite(base) && Number.isFinite(next) ? next - base : null);

  const gateDefectsFrom =
    Number.isFinite(a.regressionsSum) || Number.isFinite(a.missedFindingsSum)
      ? (a.regressionsSum || 0) + (a.missedFindingsSum || 0)
      : null;
  const gateDefectsTo =
    Number.isFinite(b.regressionsSum) || Number.isFinite(b.missedFindingsSum)
      ? (b.regressionsSum || 0) + (b.missedFindingsSum || 0)
      : null;

  return {
    group: groupLabel || 'all',
    from,
    to,
    fields: {
      firstReplyMsAvg: diff(a.firstReplyMsAvg, b.firstReplyMsAvg),
      firstReplyMsPct: pct(a.firstReplyMsAvg, b.firstReplyMsAvg),
      allCollectedMsAvg: diff(a.allCollectedMsAvg, b.allCollectedMsAvg),
      allCollectedMsPct: pct(a.allCollectedMsAvg, b.allCollectedMsAvg),
      missedSum: diff(a.missedSum, b.missedSum),
      missedPct: pct(a.missedSum, b.missedSum),
      duplicatedSum: diff(a.duplicatedSum, b.duplicatedSum),
      duplicatedPct: pct(a.duplicatedSum, b.duplicatedSum),
      reworkSum: diff(a.reworkSum, b.reworkSum),
      reworkPct: pct(a.reworkSum, b.reworkSum),
      gateDefects: diff(gateDefectsFrom, gateDefectsTo),
      gateDefectsPct: pct(gateDefectsFrom, gateDefectsTo),
      coldUncachedSum: diff(a.coldUncachedSum, b.coldUncachedSum),
      coldUncachedPct: pct(a.coldUncachedSum, b.coldUncachedSum),
      subseqUncachedSum: diff(a.subseqUncachedSum, b.subseqUncachedSum),
      subseqUncachedPct: pct(a.subseqUncachedSum, b.subseqUncachedSum),
      subseqCachedSum: diff(a.subseqCachedSum, b.subseqCachedSum),
      subseqCachedPct: pct(a.subseqCachedSum, b.subseqCachedSum),
    },
  };
}

/**
 * 按对照类型分组算差值：同一 kind 下刚好两个 arm 才算一组对比。
 * 这样一份输入同时含「对照 1」和「对照 2」时，两个对比各自出差值，而不是整表混算。
 */
function buildDeltas(records) {
  const byKind = new Map();
  for (const record of records) {
    if (!byKind.has(record.kind)) byKind.set(record.kind, []);
    byKind.get(record.kind).push(record);
  }
  const deltas = [];
  for (const [kind, group] of byKind) {
    const aggregate = aggregateByArm(group);
    const arms = Object.keys(aggregate);
    const delta = buildDelta(aggregate, arms, kind);
    if (delta) deltas.push(delta);
  }
  return deltas;
}

/* ------------------------------ 主流程 ------------------------------ */

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      [
        '用法: node scripts/bench-wave2-ab.mjs [--mock] [--input <file|dir>] [--json] [--out <file>]',
        '  --mock         使用内置演示数据',
        '  --input, -i    对照实验 JSON 文件或目录（数组 / {experiments} / {records} / bench-wait-queue 输出）',
        '  --json         输出机器可读 JSON',
        '  --out, -o      把 JSON 摘要写到文件',
        '',
      ].join('\n'),
    );
    return;
  }

  const warnings = [];
  let raw = [];
  let sourceLabel = '';

  if (args.input) {
    const loaded = loadRawRecords(args.input);
    if (!loaded.length) {
      process.stderr.write(`bench-wave2-ab: 未在 ${args.input} 找到任何 *.json 记录\n`);
      process.exitCode = 1;
      return;
    }
    raw = loaded;
    sourceLabel = resolve(args.input);
    const skipped = loaded.length - loaded.filter((item) => readJsonFile(item.__file) !== null).length;
    if (skipped > 0) warnings.push(`${skipped} 个 JSON 文件解析失败，已跳过`);
  } else if (args.mock) {
    raw = mockRecords();
    sourceLabel = '--mock（内置演示数据）';
    warnings.push('当前为 --mock 演示数据，不是实测结果；替换为 --input <对照实验目录> 才是真实结论');
  } else {
    process.stderr.write('bench-wave2-ab: 需要 --mock 或 --input <file|dir>（--help 看用法）\n');
    process.exitCode = 1;
    return;
  }

  const expanded = raw.flatMap((item) => expandRaw(item));
  const records = expanded.map((item, index) => normalizeRecord(item, index)).filter(Boolean);

  if (!records.length) {
    process.stderr.write('bench-wave2-ab: 输入里没有可识别的实验记录\n');
    process.exitCode = 1;
    return;
  }

  const incomplete = records.filter(
    (r) =>
      !Number.isFinite(r.timing.allCollectedMs) &&
      !Number.isFinite(r.collection.collected) &&
      !Number.isFinite(r.gate.reworkRounds) &&
      !Number.isFinite(r.context.coldStart.uncachedInputChars),
  );
  if (incomplete.length) warnings.push(`${incomplete.length} 条记录四项指标全缺，表格里以 — 呈现`);

  const metrics = buildMetrics(records);
  const aggregate = aggregateByArm(records);
  const arms = Object.keys(aggregate);

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    source: { kind: args.input ? (statSync(resolve(args.input)).isDirectory() ? 'dir' : 'file') : 'mock', label: sourceLabel, records: records.length },
    arms,
    metrics,
    aggregate,
    delta: buildDelta(aggregate, arms, 'all'),
    deltas: buildDeltas(records),
    warnings,
  };

  if (args.out) {
    const outPath = resolve(args.out);
    try {
      writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch (err) {
      process.stderr.write(`bench-wave2-ab: 写 ${outPath} 失败：${err?.message || err}\n`);
      process.exitCode = 1;
      return;
    }
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  process.stdout.write(renderReport(payload));
}

main();
