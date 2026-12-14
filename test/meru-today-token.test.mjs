import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const client = readFileSync(join(root, 'client.js'), 'utf8');

/**
 * 2026-11-28：侧栏账号那一行要显示「隆（今日：342.11M token）」。
 * 这段是另一支队伍手改后交回来的（`C:\Meru\Shared\tools\meru-today-token-block.js`），
 * 只存在于本机装好的副本里，升级一覆盖就没了 —— 所以搬进源码并用测试钉住，
 * 免得下次重排 usage 模块时又被挤掉。
 */
test('the sidebar account row carries today\'s token total', () => {
  assert.match(client, /const fmtToday = \(value\) => \{/u);
  assert.match(client, /const launcherButton = \(\) => document\.querySelector\('\[data-slot="settings\.launcher"\] button'\)/u);
  assert.match(client, /base = raw\.replace\(TODAY_SUFFIX, ''\)/u);
  assert.match(client, /const desired = base \+ suffix/u);
  // 1.3.2：后缀不带「今日：」；但要能把 1.3.1 画过的旧后缀剥掉，否则名字会越叠越长。
  assert.equal(/'（今日：' \+ todayText/u.test(client), false, 'the label must not carry 今日： any more');
  assert.match(client, /（\(\?:今日\[:：\]\)\?\[\\d\.\]\+\[KMB\]\? token）/u);
  // 数字同源：和热力图一样走 getCalendar + 当月切片，不另起一套统计。
  assert.match(client, /await ui\.call\('getCalendar', \[\{ month: day\.slice\(0, 7\), tz \}\]\)/u);
  assert.match(client, /days\.find\(\(row\) => row && row\.date === day\)/u);
  // 单位口径与页头一致：1e9 用 B、1e6 用 M；2026-12-04 起一律两位小数、不裁尾零。
  assert.match(client, /if \(n >= 1e9\) return \(n \/ 1e9\)\.toFixed\(2\) \+ 'B'/u);
  assert.match(client, /if \(n >= 1e6\) return \(n \/ 1e6\)\.toFixed\(2\) \+ 'M'/u);
  assert.match(client, /if \(n >= 1e3\) return \(n \/ 1e3\)\.toFixed\(2\) \+ 'K'/u);
  // 裁零会让同一行在不同时刻位数不同，数字横向抖动；这里钉住「不裁」。
  assert.equal(/trim\(\(n \//u.test(client.slice(client.indexOf('const fmtToday'), client.indexOf('const todayKey'))), false);
});

test('the today-paint loop cannot feed itself', () => {
  // 写回前必须比较，否则 MutationObserver 会被自己的写入再次触发，变成死循环。
  assert.match(client, /if \(raw !== desired\) node\.textContent = desired/u);
  // 定时器与 observer 要在插件卸载时收掉。
  assert.match(client, /window\.clearTimeout\(todayTimer\)/u);
  assert.match(client, /window\.clearInterval\(todayKeep\)/u);
  assert.match(client, /'dsh-meru-usage: today'/u);
  // 诊断埋点留着：真机上用 diag.jsonl 里的 stage=meru-today-ok 判断这段是否在跑。
  assert.match(client, /stage: 'meru-today-' \+ stage/u);
});

test('the account row never caches a placeholder as the name', () => {
  // 2026-11-30 真机：账号行被写成「更多（今日：6.31M token）」，因为基础名在
  // 第一次 paint（资料还没 ready）时被缓存成了占位词，之后写不回来。
  // 现在的规矩：判据分层（dataset 记号优先、形状正则兜底），命中占位词一律不写。
  assert.equal(/baseName/u.test(client), false, 'the base name must not be cached across paints');
  assert.match(client, /const markedBase = ds \? ds\.meruBase : undefined/u);
  assert.match(client, /raw === markedBase \+ markedSuffix/u);
  assert.match(client, /base = raw\.replace\(TODAY_SUFFIX, ''\)/u);
  assert.match(client, /PLACEHOLDER_NAMES = \['更多', '已登录 DeepSeek', '登录'/u);
  assert.match(client, /if \(base\.trim\(\) === '' \|\| PLACEHOLDER_NAMES\.indexOf\(base\.trim\(\)\) >= 0\) return/u);
  // 锚点固定成 trigger 里的 span.label，不再靠「最长文本叶子」猜。
  assert.match(client, /btn\.querySelector\(':scope > span \+ span'\)/u);
  // 写过的行留记号：真名字、我们加的尾巴、「画过」标记三件套。
  assert.match(client, /ds\.meruBase = base/u);
  assert.match(client, /ds\.meruSuffix = suffix/u);
  assert.match(client, /ds\.meruToday = '1'/u);
});

test('fetch period and keepalive period are independent, and the keepalive still repaints', () => {
  // 1.3.2：保活从 1500 ms 降到 60000 ms（用户 m01416 拍板）。两条必须各自写死，
  // 将来谁想把它们合成一个常量，这条测试会先红。
  // 取数那一侧 2026-12-10 起改自适应（见下一条）；保活仍是 60 s，只重画不取数。
  assert.match(client, /const todayKeep = window\.setInterval\(paintToday, 60000\)/u);
  assert.equal(/paintToday, 1500\)/.test(client), false, 'the keepalive must not stay at 1500 ms');
});
test('the fetch period adapts to how far today is from the threshold', () => {
  // 2026-12-10 用户拍板：平时 17 分钟一次；离一亿还剩 ≤ 100 万 token 改 3 分钟；
  // 还剩 ≤ 7 万 token 改 1 分钟。上一次刷新落定之后才排下一次，不并发。
  assert.match(client, /const SLOW_MS = 17 \* 60 \* 1000/u);
  assert.match(client, /const MID_MS = 3 \* 60 \* 1000/u);
  assert.match(client, /const FAST_MS = 60 \* 1000/u);
  assert.match(client, /const NEAR_REMAIN = 1000000/u);
  assert.match(client, /const EDGE_REMAIN = 70000/u);
  assert.match(client, /if \(remain <= EDGE_REMAIN\) return FAST_MS/u);
  assert.match(client, /if \(remain <= NEAR_REMAIN\) return MID_MS/u);
  assert.match(client, /return SLOW_MS/u);
  // 改成「每一亿弹一次」之后，等的是下一亿：1.5 亿时剩下的不是 -0.5 亿，而是 0.5 亿。
  assert.match(client, /const step = achievementThreshold > 0 \? achievementThreshold : 100000000/u);
  assert.match(client, /const nextMark = \(Math\.floor\(todayTotal \/ step\) \+ 1\) \* step/u);
  assert.match(client, /const remain = nextMark - todayTotal/u);
  // 自排程 + 卸载收 timeout；不许再出现固定周期的取数。
  assert.match(client, /refreshToday\(\)\.then\(scheduleToday, scheduleToday\)/u);
  assert.match(client, /window\.clearTimeout\(todayTimer\)/u);
  assert.equal(/setInterval\(refreshToday/u.test(client), false, 'no fixed fetch interval any more');
  // 门槛与成就弹窗共用一份：宿主 config 下来时写进同一个变量。
  assert.match(client, /achievementThreshold = state\.threshold/u);
  assert.match(client, /let achievementThreshold = 100000000/u);
});
