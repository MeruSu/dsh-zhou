#!/usr/bin/env node
// build-history-seed.mjs
// 把只读历史账本文档（账本-历史token与命中率.md）解析成插件内置 seed JSON。
// 纯 Node ESM，零依赖（只 node:fs / node:path / node:url）。
//
// 用法：
//   node tools/build-history-seed.mjs                # 用默认 in/out
//   node tools/build-history-seed.mjs <in.md> <out.json>
//
// 默认输入： ../../../../../Shared/ledger/账本-历史token与命中率.md（相对本脚本，不写死盘符）
// 默认输出： ../usage/history-seed.json（相对本脚本）
//
// 自检失败即 process.exitCode = 1 并打印原因。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------
// scriptDir = <...>/dsh-zhou/tools
// 上溯 5 级到盘符根下的 Meru，再进 Shared/ledger（不写死 C:\ 之类盘符）。
const defaultIn = path.resolve(
  scriptDir,
  '..', '..', '..', '..', '..',
  'Shared', 'ledger', '账本-历史token与命中率.md'
);
const defaultOut = path.resolve(scriptDir, '..', 'usage', 'history-seed.json');

const inPath = process.argv[2] ? path.resolve(process.argv[2]) : defaultIn;
const outPath = process.argv[3] ? path.resolve(process.argv[3]) : defaultOut;

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const sessionsDir = path.join(
  HOME, '.dsh', 'storages', 'session_projcache', 'sessions'
);

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function fail(msg) {
  console.error('[FAIL] ' + msg);
  process.exitCode = 1;
}
function die(msg) {
  console.error('[FAIL] ' + msg);
  process.exit(1);
}

// 表格行 -> 单元格数组（去掉首尾空段，逐格 trim）
function splitRow(line) {
  const parts = line.split('|');
  if (parts.length && parts[0].trim() === '') parts.shift();
  if (parts.length && parts[parts.length - 1].trim() === '') parts.pop();
  return parts.map((s) => s.trim());
}
function isSeparator(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '');
}
function parseInteger(cell) {
  const t = (cell ?? '').trim();
  if (t === '' || t === '无数据' || t === '—' || t === '-') return null;
  const v = t.replace(/[, ]/g, '');
  if (!/^-?\d+$/.test(v)) return null;
  return parseInt(v, 10);
}
function parsePct(cell) {
  const t = (cell ?? '').trim();
  if (t === '' || t === '无数据' || t === '—' || t === '-') return null;
  const v = t.replace('%', '').trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return null;
  // 百分数 -> 0..1，四位小数
  return Math.round((n / 100) * 1e4) / 1e4;
}

// 从「标题（prefix）」里拆出标题和前缀
function splitTitlePrefix(cell) {
  const m = String(cell).match(/^(.*)[（(]([^（）()]+)[）)]\s*$/);
  if (m) return { title: m[1].trim(), prefix: m[2].trim() };
  return { title: String(cell).trim(), prefix: null };
}

// ---------------------------------------------------------------------------
// 读文档
// ---------------------------------------------------------------------------
if (!fs.existsSync(inPath)) die('输入文件不存在: ' + inPath);
const raw = fs.readFileSync(inPath, 'utf8');
const lines = raw.split(/\r?\n/);

const dayRows = [];
const sessionRows = [];
let section = null;
for (const line of lines) {
  if (/^##\s*一、按日/.test(line)) { section = 'days'; continue; }
  if (/^##\s*二、现存会话/.test(line)) { section = 'sessions'; continue; }
  if (/^##\s*三、/.test(line)) { section = 'totals'; continue; }
  if (/^##\s*数据来源/.test(line)) { section = 'notes'; continue; }
  if (section !== 'days' && section !== 'sessions') continue;
  if (!line.trim().startsWith('|')) continue;
  const cells = splitRow(line);
  if (isSeparator(cells)) continue;
  if (section === 'days') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cells[0])) continue; // 跳表头「日期」
    if (cells.length < 3) continue;
    dayRows.push({ date: cells[0], totalCell: cells[1], hrCell: cells[2] });
  } else {
    if (cells[0] === '会话') continue; // 跳表头
    if (cells.length < 3) continue;
    sessionRows.push({ nameCell: cells[0], totalCell: cells[1], hrCell: cells[2] });
  }
}

// ---------------------------------------------------------------------------
// 组 days
// ---------------------------------------------------------------------------
const days = {};
for (const r of dayRows) {
  const total = parseInteger(r.totalCell);
  const hr = parsePct(r.hrCell);
  if (total === null && hr === null) continue; // 「无数据」的日子不进 days
  days[r.date] = {
    total: total === null ? 0 : total,
    hitRate: hr === null ? 0 : hr,
    approx: true,
  };
}
const dayKeys = Object.keys(days).sort(); // 日期升序
const daysOrdered = {};
for (const k of dayKeys) daysOrdered[k] = days[k];

// ---------------------------------------------------------------------------
// 组 sessions + 匹配真实 sessionId
// ---------------------------------------------------------------------------
// 文件名 -> { file, stem, stripped }
//   stem     = 去掉 .json 的真实会话 id（保留 session- / core- 前缀；宿主运行时用的就是它）
//   stripped = 去掉 session- 后用于跟前缀列比对的名字（仅用于匹配，不写进 seed）
function listSessionFiles() {
  if (!fs.existsSync(sessionsDir)) return { files: [], ok: false };
  const out = [];
  for (const e of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const stem = e.name.slice(0, -'.json'.length);
    const stripped = stem.replace(/^session-/, '');
    out.push({ file: e.name, stem, stripped });
  }
  return { files: out, ok: true };
}
const { files: sessionFiles, ok: sessionsOk } = listSessionFiles();
if (!sessionsOk) {
  console.warn('[WARN] 会话缓存目录不存在，sessionId 将无法匹配: ' + sessionsDir);
}

// 标题按需懒加载（避免无谓解析大 JSON）
const titleCache = new Map();
function getTitle(f) {
  if (titleCache.has(f.file)) return titleCache.get(f.file);
  let t = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(sessionsDir, f.file), 'utf8'));
    t = j?.record?.rows?.title?.val ?? null;
  } catch {
    t = null;
  }
  titleCache.set(f.file, t);
  return t;
}

function matchByPrefix(prefix) {
  if (!prefix) return null;
  const hits = sessionFiles.filter(
    (f) => f.stripped.startsWith(prefix) || f.stem.startsWith(prefix)
  );
  if (hits.length === 1) return hits[0].stem; // 返回真实 id（含 session-/core- 前缀）
  return null; // 0 或多个都不算「唯一匹配」，交给标题兜底
}
function matchByTitle(title) {
  if (!title) return null;
  const hits = sessionFiles.filter((f) => {
    const ft = getTitle(f);
    if (!ft) return false;
    return ft === title || ft.startsWith(title) || title.startsWith(ft);
  });
  if (hits.length === 1) return hits[0].stem;
  return null;
}

const sessList = [];
const unmatched = [];
for (const r of sessionRows) {
  const { title, prefix } = splitTitlePrefix(r.nameCell);
  const total = parseInteger(r.totalCell);
  const hr = parsePct(r.hrCell);
  let sessionId = matchByPrefix(prefix);
  if (!sessionId) sessionId = matchByTitle(title); // 前缀对不上再按标题对
  sessList.push({
    prefix,
    title,
    total: total === null ? 0 : total,
    hitRate: hr === null ? 0 : hr,
    sessionId: sessionId || null,
  });
  if (!sessionId) unmatched.push({ prefix: prefix ?? '', title });
}

// 会话按 total 降序（并列再按 prefix 升序，保证幂等）
sessList.sort((a, b) => (b.total - a.total) || String(a.prefix).localeCompare(String(b.prefix)));

const sessionsObj = {};
for (const s of sessList) {
  sessionsObj[String(s.prefix)] = {
    sessionId: s.sessionId,
    title: s.title,
    total: s.total,
    hitRate: s.hitRate,
  };
}
unmatched.sort((a, b) => String(a.prefix).localeCompare(String(b.prefix)));

// ---------------------------------------------------------------------------
// coverage / totals
// ---------------------------------------------------------------------------
const fromDate = dayKeys.length ? dayKeys[0] : '2026-10-09';
const toDate = dayKeys.length ? dayKeys[dayKeys.length - 1] : '2026-11-28';
const spanDays =
  Math.round((Date.parse(toDate + 'T00:00:00Z') - Date.parse(fromDate + 'T00:00:00Z')) / 86400000) + 1;

const sumDays = dayKeys.reduce((a, k) => a + days[k].total, 0);
const sumSessions = sessList.reduce((a, s) => a + s.total, 0);

const seed = {
  version: 1,
  source: path.basename(inPath),
  generatedAt: '2026-11-28',
  coverage: { from: fromDate, to: toDate, dayCount: spanDays },
  days: daysOrdered,
  sessions: sessionsObj,
  unmatched,
  totals: { days: sumDays, sessions: sumSessions },
};

// ---------------------------------------------------------------------------
// 自检（从文档自身抽取应然值）
// ---------------------------------------------------------------------------
const mDataDays = raw.match(/(\d+)\s*个有数据的日子/);        // 43（10-09→11-26）
const claimedDataDays = mDataDays ? parseInt(mDataDays[1], 10) : null;
const supplementDays = dayKeys.filter((d) => d > '2026-11-26').length; // 11-27/28 补算
const expectedDayCount = claimedDataDays === null ? null : claimedDataDays + supplementDays;

const mGrand = raw.match(/全日期全会话\s*\|\s*([\d,]+)/);       // 三表合计
const docGrandTotal = mGrand ? parseInteger(mGrand[1]) : null;
const mSessTotal = raw.match(/会话表合计\s*([\d,]+)/);          // 会话表合计
const docSessionTotal = mSessTotal ? parseInteger(mSessTotal[1]) : null;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`[check] ${name}: ${detail} ${ok ? 'OK' : 'FAIL'}`);
}

check(
  'days 条目数 == 文档声称的有数据天数',
  expectedDayCount !== null && dayKeys.length === expectedDayCount,
  `parsed=${dayKeys.length} expected=${expectedDayCount}(${claimedDataDays}+${supplementDays})`
);
check(
  'sum(days.total) == 文档合计',
  docGrandTotal !== null && sumDays === docGrandTotal,
  `parsed=${sumDays} doc=${docGrandTotal}`
);
check(
  'sessions 条数 == 40',
  sessList.length === 40,
  `parsed=${sessList.length}`
);
check(
  'sum(sessions.total) == 文档会话合计',
  docSessionTotal !== null && sumSessions === docSessionTotal,
  `parsed=${sumSessions} doc=${docSessionTotal}`
);

const allDayRates = dayKeys.map((k) => days[k].hitRate);
const allSessRates = sessList.map((s) => s.hitRate);
const dayRatesOk = allDayRates.every((v) => v >= 0 && v <= 1);
const sessRatesOk = allSessRates.every((v) => v >= 0 && v <= 1);
check('days hitRate 都在 0..1', dayRatesOk,
  `min=${Math.min(...allDayRates)} max=${Math.max(...allDayRates)}`);
check('sessions hitRate 都在 0..1', sessRatesOk,
  `min=${Math.min(...allSessRates)} max=${Math.max(...allSessRates)}`);

// 硬校验（S1 防复发）：每个非 null 的 sessionId，其 <sessionId>.json 必须真实存在。
// 注意 sessionId 是文件 stem（保留 session- 前缀），不是去掉前缀的名字。
const missingIdFiles = [];
if (sessionsOk) {
  for (const s of sessList) {
    if (!s.sessionId) continue;
    if (!fs.existsSync(path.join(sessionsDir, s.sessionId + '.json'))) {
      missingIdFiles.push(s.sessionId);
    }
  }
}
check(
  '每个非 null sessionId 的会话文件都存在',
  missingIdFiles.length === 0,
  `missing=${missingIdFiles.length}${missingIdFiles.length ? ' [' + missingIdFiles.join(', ') + ']' : ''}`
);

const matched = sessList.filter((s) => s.sessionId).length;
console.log(`[info] sessions 匹配真实 sessionId: ${matched}/${sessList.length}；未匹配: ${unmatched.length}`);
for (const u of unmatched) console.log(`[unmatched] ${u.prefix}  ${u.title}`);

const allOk = checks.every((c) => c.ok);
if (!allOk) {
  console.error('[FAIL] 自检未通过，未写出 seed。');
  process.exitCode = 1;
} else {
  // -------------------------------------------------------------------------
  // 写出（幂等：确定性排序 + 2 空格缩进 + 末尾换行）
  // -------------------------------------------------------------------------
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(seed, null, 2) + '\n', 'utf8');
  console.log('[ok] 写出: ' + outPath);
  console.log(`[ok] days=${dayKeys.length} sessions=${sessList.length} totals.days=${sumDays} totals.sessions=${sumSessions}`);
}
