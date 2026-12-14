// Joins screen files, capture results and the MPM/UFM snapshots into dist/index.html.
import { copyFile, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { extractScreennames } from './extract.mjs';
import { search } from './search.mjs';
import { grouped, layout } from './board.mjs';

const json = async (p) => JSON.parse(await readFile(p, 'utf8'));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const config = await json('config.json');
// a branch run (src/branch.mjs) builds into its own folder, reads that branch's source and compares against the master run
const OUT = process.env.ONE_SOURCE_OUT || 'dist';
// a branch run compares against the master run; a run never compares against its own folder (that is what history/ is for)
const BASE = process.env.ONE_SOURCE_BASELINE && resolve(process.env.ONE_SOURCE_BASELINE) !== resolve(OUT) ? process.env.ONE_SOURCE_BASELINE : null;
const MONOREPO = process.env.ONE_SOURCE_MONOREPO || config.monorepo;
const LABEL = process.env.ONE_SOURCE_LABEL || '';
const capture = await json(`${OUT}/capture.json`);
const mpm = await json('data/mpm.json');
const mpmBody = await json('data/mpm-body.json');
// a branch run writes its own history (src/branch.mjs); older runs fall back to the shared copy
const history = await json(`${OUT}/history.json`).catch(() => json('data/history.json'));
const ufm = await json('data/ufm.json');
const glossary = (await json('data/glossary.json')).terms;

const screens = [];
for (const file of (await readdir('screens')).filter((f) => f.endsWith('.json')).sort()) {
	const screen = await json(`screens/${file}`);
	const source = await readFile(`${MONOREPO}/${screen.source}`, 'utf8').catch(() => ''); // a branch may not have the page yet
	const cases = screen.cases.map((c) => ({ ...c, result: capture.find((r) => r.file === file && r.caseId === c.id) }));
	// a screenname declared in a child component is not in the page file, so the names the cases really sent count as well
	const fired = new Set(cases.flatMap((c) => (c.result?.enlog.events || []).map((e) => Object.values(e)[0]?.screenname)).filter(Boolean));
	screens.push({ ...screen, id: file.replace('.json', ''), cases, screennames: [...new Set([...extractScreennames(source), ...fired])], fired });
}

// One sendJson call can carry several logs ({dataTalkView, braze}), and the apps spell the keys in mixed case (screenName, eventtype).
// A value that is not an object ({dataTalkViewAuto: false}) is a setting, not a metric, and is left out.
const EVENT_KIND = { datatalkview: '화면', datatalkviewsingle: '레이어·팝업', datatalkclick: '클릭', datatalkcustom: '사용자 정의', braze: 'Braze' };
const EVENT_TYPE = { datatalkview: 'VIEW', datatalkviewsingle: 'VIEW', datatalkclick: 'CLICK', braze: 'BRAZE' };
const eventViews = (event) =>
	Object.entries(event).filter(([, body]) => body && typeof body === 'object').map(([key, raw]) => {
		const body = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
		const kind = key.toLowerCase();
		const type = EVENT_TYPE[kind] || String(body.eventtype || 'CUSTOM').toUpperCase();
		const custom = body.customevent || {};
		// rules (frontencar-mobile/.claude/rules/enlog.md): keys are lowercase, hit has no Korean, clicks are declared as attributes.
		// eventType is left alone: the TS type spells it in camel case and the team has not settled it.
		const upper = Object.keys(raw).filter((k) => k !== k.toLowerCase() && k.toLowerCase() !== 'eventtype');
		const flags = [upper.length ? `키에 대문자: ${upper.join(', ')}` : null, kind === 'datatalkclick' ? '예전 방식(dataTalkClick 호출). 클릭은 속성으로 선언하는 것이 규칙' : null, /[가-힣]/.test(body.hit || '') ? 'hit에 한글' : null].filter(Boolean);
		// name and group stay for the search text and the change report
		return { type, kind: EVENT_KIND[kind] || key, screenname: body.screenname || '', eventnamegroup: body.eventnamegroup || '', eventname: body.eventname || custom.name || '', hit: body.hit || '', param: body.param || body.params || custom.param || {}, flags,
			name: (type === 'VIEW' ? body.screenname || body.eventname : body.eventname || body.screenname) || custom.name || '', group: body.eventnamegroup || '' };
	});

// Change detection: per case, what differs in the words on screen, the metrics, and the image file.
// Against the master run for a branch (BASE), and against the copies in history/ that src/branch.mjs keeps before it
// captures a screen again, for any run.
const baseline = BASE ? await json(`${BASE}/capture.json`).catch(() => null) : null;
const baselineAt = baseline ? (await stat(`${BASE}/capture.json`)).mtime.toISOString().slice(0, 10) : '';
// ponytail: multiset difference, so it says what appeared and disappeared but not where; fine for alert copy and event lists
const minus = (a, b) => { const left = [...b]; return a.filter((x) => { const i = left.indexOf(x); return i < 0 || !left.splice(i, 1); }); };
// Compared as a set of event names, without parameters. Measured on 2026-12-03 over repeated captures of the same commit:
// screens send their view event before their data arrives, so the same code yields the event once or twice, and with
// estimateid "" or "1", title "믿고플러스" or "믿고재견적". Parameters and repeat counts are therefore noise, not change.
// ponytail: a real parameter change is missed; compare parameters only for events sent after a user step if that matters.
const signals = (r) => [...new Set([
	...(r.enlog.events || []).flatMap(eventViews).map((e) => `[${e.type}] ${[e.name, e.group].filter(Boolean).join(' / ')}`),
	...(r.enlog.clickTargets || []).map(({ text, ...rest }) => `[클릭 대상] ${text} ${JSON.stringify(rest)}`),
])];
// Decodes a Playwright screenshot (8-bit, non-interlaced PNG) to raw rows so two captures can be compared pixel by pixel.
function pixels(png) {
	let at = 8, width = 0, bpp = 0;
	const data = [];
	while (at < png.length) {
		const len = png.readUInt32BE(at), type = png.toString('latin1', at + 4, at + 8), body = png.subarray(at + 8, at + 8 + len);
		if (type === 'IHDR') { width = body.readUInt32BE(0); bpp = { 2: 3, 6: 4 }[body[9]]; }
		if (type === 'IDAT') data.push(body);
		at += len + 12;
	}
	const raw = inflateSync(Buffer.concat(data)), stride = width * bpp, out = Buffer.alloc((raw.length / (stride + 1)) * stride);
	for (let y = 0; y * (stride + 1) < raw.length; y++) {
		const filter = raw[y * (stride + 1)];
		for (let x = 0; x < stride; x++) {
			const i = y * stride + x, a = x >= bpp ? out[i - bpp] : 0, b = y ? out[i - stride] : 0, c = x >= bpp && y ? out[i - stride - bpp] : 0;
			const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
			out[i] = (raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]) & 255;
		}
	}
	return out;
}
// ponytail: the same screen captured twice differs by a few faint antialiasing pixels (measured: 1 and 24 of 2.6M, none over 40),
// so "looks different" means at least 20 clearly different channel values or a different size. Tune here if it misses or cries wolf.
const looksDifferent = (pa, pb) => {
	if (pa.equals(pb)) return false;
	const [a, b] = [pixels(pa), pixels(pb)];
	if (a.length !== b.length) return true;
	let n = 0;
	for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 40 && ++n >= 20) return true;
	return false;
};
async function diffOf(was, wasDir, now, nowDir) {
	const [a, b] = [was.text.split(' '), now.text.split(' ')];
	// "unstable" on a case names what differs between runs of the same code and is therefore not compared:
	// "image" (a spinner or other animation is on screen) or "metric" (an app-side race decides what is sent)
	const unstable = screens.find((x) => `${x.id}.json` === now.file)?.cases.find((c) => c.id === now.caseId)?.unstable;
	const [sa, sb] = unstable === 'metric' ? [[], []] : [signals(was), signals(now)];
	// ponytail: byte comparison of the PNG; a pixel-tolerant diff is the upgrade if captures ever turn out not to be repeatable
	const [pa, pb] = await Promise.all([readFile(`${wasDir}/${was.shot}`).catch(() => null), readFile(`${nowDir}/${now.shot}`).catch(() => null)]);
	const d = { textGone: minus(a, b).join(' '), textNew: minus(b, a).join(' '), metricGone: minus(sa, sb), metricNew: minus(sb, sa), pixels: unstable !== 'image' && !!pa && !!pb && looksDifferent(pa, pb) };
	return !d.textGone && !d.textNew && !d.metricGone.length && !d.metricNew.length && !d.pixels ? null : { ...d, hasBefore: !!pa };
}
const changes = {};
for (const now of baseline ? capture : []) {
	const was = baseline.find((r) => r.file === now.file && r.caseId === now.caseId);
	if (!was) { changes[now.shot] = { isNew: true }; continue; }
	const d = await diffOf(was, BASE, now, OUT);
	if (!d) continue;
	d.label = `master 기준본(${baselineAt})과 달라졌습니다.`;
	d.before = now.shot.replace(/\.png$/, '.before.png');
	if (d.hasBefore) await copyFile(`${BASE}/${was.shot}`, `${OUT}/${d.before}`);
	changes[now.shot] = d;
}

// Update history, newest first. Each update's copy is compared with what replaced it: the next newer copy of that case,
// or the current capture.
const updates = [];
for (const id of await readdir(`${OUT}/history`).catch(() => [])) {
	const entry = await json(`${OUT}/history/${id}/entry.json`).catch(() => null);
	if (entry?.done) updates.push({ ...entry, id, rows: await json(`${OUT}/history/${id}/capture.json`) });
}
updates.sort((x, y) => y.at.localeCompare(x.at));
const md = (iso) => iso.slice(5, 10).replace('-', '/');
const past = {}; // shot -> changes, newest first
for (const now of capture) {
	let after = now, afterDir = OUT;
	for (const u of updates) {
		if (!u.screens[now.file]) continue;
		const was = u.rows.find((r) => r.file === now.file && r.caseId === now.caseId);
		if (!was) break; // the case did not exist before this update
		const dir = `${OUT}/history/${u.id}`;
		const d = await diffOf(was, dir, after, afterDir);
		if (d) (past[now.shot] ||= []).push({ ...d, latest: u === updates[0], label: `${md(u.at)} 업데이트(${u.from.slice(0, 7)} → ${u.to.slice(0, 7)})에서 달라졌습니다.`, why: u.screens[now.file].why, commits: u.screens[now.file].commits, before: d.hasBefore ? `history/${u.id}/${was.shot}` : null });
		[after, afterDir] = [was, dir];
	}
}
const latest = updates[0];
const summary = BASE ? `master(${baselineAt}) 대비` : latest ? `최근 업데이트 ${md(latest.at)} (${latest.from.slice(0, 7)} → ${latest.to.slice(0, 7)}): 다시 찍은 화면 ${Object.keys(latest.screens).length}개` : '';

// ponytail: groups come from the wording of the case title; set "group" on a case in screens/*.json to override
const GROUPS = ['기본 상태', 'AI 심사 결과', '레이어·안내', '오류·얼럿'];
const groupOf = (c) => c.group || (/얼럿|모달|확인창|오류|실패/.test(c.title) ? GROUPS[3] : /바텀시트|레이어|패널|토스트/.test(c.title) ? GROUPS[2] : /AI 심사/.test(c.title) ? GROUPS[1] : GROUPS[0]);

const figmaUrl = (nodeId) => `${ufm.fileUrl}?node-id=${nodeId.replace(':', '-')}`;
const ufmState = (name) => {
	const u = ufm.screens[name];
	if (!u) return { state: 'unknown', label: '확인 안 함' };
	if (!u.found) return { state: 'miss', label: '없음' };
	return { state: u.note ? 'warn' : 'hit', label: `있음${u.count ? ` ${u.count}곳` : ''}${u.note ? `, ${u.note}` : ''}`, url: u.nodeId ? figmaUrl(u.nodeId) : undefined };
};
const mpmState = (name) => {
	const m = mpm.screens[name];
	return !m ? { state: 'miss', label: '없음' } : m.sections.length ? { state: 'hit', label: `정책 ${m.sections.length}개 절` } : { state: 'warn', label: '매핑표에 있으나 대응 절 없음' };
};

// The linked heading plus every deeper heading that follows it on the same page, in document order.
// ponytail: a sub-section that the mapping table also links on its own shows up twice (under its parent and by itself)
const samePage = (a, b) => a.url.split('#')[0] === b.url.split('#')[0];
const withChildren = (url) => {
	const all = mpmBody.sections;
	const at = all.findIndex((b) => b.url === url);
	if (at < 0) return [];
	let end = at + 1;
	while (end < all.length && samePage(all[end], all[at]) && all[end].level > all[at].level) end++;
	return all.slice(at, end);
};

// Funnels come from config.json in the order the code moves; a screen file no funnel lists lands in "기타".
// A step is a screen id, or { id, from, note, evidence }: "from" is the screen that opens it when that is not the step
// before it (a sub-screen that returns, or a branch); "evidence" is a line a person read in the code for a move the map
// could not read, checked at every build so it cannot go stale silently. An id written like "sell:/apply/car-info" is
// a screen of the map that has no capture yet: it is part of the path on the map, and is left out of the detail view.
// The screen map (src/map.mjs), joined with what the catalog knows about the captured screens. null when no map was built.
const map = await json(`${OUT}/map.json`).catch(() => json('data/map.json')).catch(() => null);
// config.mapOnly narrows the map and the detail tab to screens tied to those words: in the route, the page file path, the page source,
// the screen definition or the captured text. Funnel screens and the start screen always stay. Remove the key to show everything.
if (map && config.mapOnly?.length) {
	const words = config.mapOnly.map((w) => w.toLowerCase());
	const has = (t) => words.some((w) => String(t).toLowerCase().includes(w));
	const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
	const captured = JSON.parse(read(`${OUT}/capture.json`) || '[]');
	const inFunnel = new Set(config.funnels.flatMap((f) => f.screens.map((x) => x.id || x)));
	const keep = (m) => m.id === 'car:/' || inFunnel.has(m.id) || inFunnel.has(m.capture) || has(m.route) || has(m.file) || has(read(`${MONOREPO}/${m.file}`))
		|| (m.capture && (has(read(`screens/${m.capture}.json`)) || captured.some((r) => r.file === `${m.capture}.json` && has(r.text))));
	const total = Object.keys(map.screens).length;
	map.screens = Object.fromEntries(Object.entries(map.screens).filter(([, m]) => keep(m)));
	map.index = Object.fromEntries(Object.entries(map.index).filter(([id]) => map.screens[id]).map(([id, ix]) => [id, { ...ix, out: ix.out.filter((e) => map.screens[e.to]), in: ix.in.filter((e) => map.screens[e.from]) }]));
	const left = Object.values(map.screens);
	// the detail tab follows the map: a captured screen whose map screen is hidden goes too
	const kept = new Set(left.map((m) => m.capture));
	screens.splice(0, screens.length, ...screens.filter((x) => kept.has(x.id)));
	map.stats = { ...map.stats, screens: left.length, hidden: total - left.length, captured: left.filter((m) => m.capture).length, byService: Object.fromEntries(Object.keys(map.stats.byService).map((k) => [k, left.filter((m) => m.service === k).length])) };
}
const allSteps = (f) => f.screens.map((x) => (typeof x === 'string' ? { id: x } : x));
const steps = (f) => allSteps(f).filter((x) => screens.some((s) => s.id === x.id));
const listed = new Set(config.funnels.flatMap((f) => steps(f).map((x) => x.id)));
const funnels = [...config.funnels, { name: '기타', screens: screens.filter((s) => !listed.has(s.id)).map((s) => s.id) }]
	.map((f) => ({ name: f.name, steps: steps(f), path: allSteps(f), screens: steps(f).map((x) => x.id) }))
	.filter((f) => f.screens.length);
const flow = funnels.flatMap((f) => f.screens);
screens.sort((a, b) => flow.indexOf(a.id) - flow.indexOf(b.id));

// What the page needs, per screen: cases, the policy text linked through its screennames, and the OP20 keys that text cites.
const view = screens.map((s) => {
	const seen = new Set();
	const policies = s.screennames
		.flatMap((name) => mpm.screens[name]?.sections || [])
		.filter((sec) => !seen.has(sec.url) && seen.add(sec.url))
		.map((sec) => ({ ...sec, parts: withChildren(sec.url).map((b) => ({ heading: b.heading, text: b.text, html: b.html })) }));
	const cited = {};
	for (const p of policies) for (const part of p.parts) for (const key of part.text.match(/OP20-\d+/g) || []) (cited[key] ??= new Set()).add(`${p.mpm} ${p.title}`);
	// One timeline entry per ticket: the commits that name it first, plus tickets only the policy text cites (dated by Jira).
	const byKey = {};
	for (const c of history.screens[s.id]?.commits || []) (byKey[c.keys[0] || ''] ??= []).push(c);
	for (const key of Object.keys(cited)) byKey[key] ??= [];
	const timeline = Object.entries(byKey)
		.map(([key, commits]) => {
			const issue = history.issues[key];
			const dates = commits.map((c) => c.date).sort();
			return {
				key,
				summary: issue?.summary || '',
				type: issue?.type || '',
				from: dates[0] || issue?.created || '',
				to: dates.at(-1) || issue?.resolved || issue?.created || '',
				cited: [...(cited[key] || [])],
				commits: commits.map((c) => ({ date: c.date, subject: c.subject.replace(/^(\([a-z]+\))?\s*#\S+\s*/i, '$1 ').trim() })),
			};
		})
		.sort((a, b) => !a.key - !b.key || b.to.localeCompare(a.to));
	const parts = [...new Set(policies.map((p) => p.mpm))];
	return {
		id: s.id,
		name: s.title.split(' · ').slice(1).join(' · ') || s.title,
		title: s.title,
		route: s.route,
		source: s.source,
		screennames: s.screennames.map((name) => ({ name, fired: s.fired.has(name), mpm: mpmState(name), ufm: ufmState(name) })),
		policies,
		timeline,
		historyFiles: history.screens[s.id]?.files.length || 0,
		pages: mpmBody.pages.filter((p) => parts.some((m) => p.title.includes(m))).map((p) => ({ title: p.title, version: p.version, updatedAt: p.updatedAt.slice(0, 10), url: `https://encar.atlassian.net/wiki/spaces/C2X/pages/${p.id}` })),
		api: [...new Set(s.cases.flatMap((c) => c.result?.api || []))],
		unmocked: [...new Set(s.cases.flatMap((c) => c.result?.unmocked || []))],
		// a definition may name its own group ("사이드 메뉴", "입력"); those sit between the usual ones and the errors, which stay last
		groups: [...GROUPS.slice(0, 3), ...new Set(s.cases.map(groupOf).filter((g) => !GROUPS.includes(g))), GROUPS[3]].map((g) => ({
			name: g,
			cases: s.cases.filter((c) => groupOf(c) === g).map((c) => ({ id: c.id, title: c.title, when: c.when, note: c.note, shot: c.result?.shot, error: c.result?.error, change: changes[c.result?.shot] || (past[c.result?.shot]?.[0]?.latest ? past[c.result?.shot][0] : null), older: (past[c.result?.shot] || []).filter((x) => !x.latest), events: (c.result?.enlog.events || []).flatMap(eventViews), clicks: c.result?.enlog.clickTargets || [] })),
		})).filter((g) => g.cases.length),
	};
});

const mark = (st) => `<td class="${st.state}">${st.url ? `<a href="${esc(st.url)}">${esc(st.label)}</a>` : esc(st.label)}</td>`;
const matrixRows = view
	.flatMap((s) => s.screennames.map((n) => `<tr><th scope="row">${esc(n.name)}<span class="dim block">${esc(s.name)}${n.fired ? '' : ' (캡처한 케이스에서는 발생 안 함)'}</span></th><td class="hit">선언됨</td>${mark(n.mpm)}${mark(n.ufm)}</tr>`))
	.join('');

// routes that never show a screen of their own (they pass the visitor on, or are PC/app only), with the reason
const excluded = await json('screens-excluded.json').catch(() => ({}));
// map-groups.json shelves the board: categories, each with groups, each with route patterns ("*" = any run of characters).
// A screen goes to the most specific pattern that fits it (a longer pattern wins), so the order in the file is only the display order.
const mapGroups = await json('map-groups.json').catch(() => null);
// QA test cases written by reading each page's code; every row names the line it was read from. Prototype: 소유주 인증 only.
const testcases = await json('testcases.json').catch(() => ({}));
const groupRules = (mapGroups || []).flatMap((cat, ti) => cat.groups.flatMap((g, gi) => g.match.map((m) => ({ at: [ti, gi], weight: m.replace(/\*/g, '').length, re: new RegExp(`^${m.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`) })))).sort((a, b) => b.weight - a.weight);
const groupAt = (id) => groupRules.find((r) => r.re.test(id))?.at || [mapGroups.length - 1, mapGroups.at(-1).groups.length - 1];
const mapView = map && (() => {
	const byCapture = Object.fromEntries(view.map((v) => [v.id, v]));
	const idOf = Object.fromEntries(Object.values(map.screens).filter((m) => m.capture).map((m) => [m.capture, m.id]));
	const strength = (a, b) => {
		const link = map.index[a]?.out.find((o) => o.to === b);
		return !link ? 'none' : link.kind === 'common' ? 'common' : 'ok';
	};
	// The saved funnels as paths on the map. For each step: how the code gets there from the step that opens it.
	const next = {};
	for (const [id, ix] of Object.entries(map.index)) next[id] = new Set(ix.out.filter((o) => o.kind !== 'common').map((o) => o.to));
	// shortest chain of moves the code shows, through at most 3 screens in between
	const chain = (a, b) => {
		let layer = [[a]];
		const seen = new Set([a]);
		for (let hop = 0; hop < 4; hop++) {
			const grown = [];
			for (const p of layer) for (const n of next[p.at(-1)] || []) {
				if (n === b) return p.slice(1);
				if (!seen.has(n)) { seen.add(n); grown.push([...p, n]); }
			}
			layer = grown;
		}
		return null;
	};
	const gapNote = {};
	const paths = [];
	for (const f of funnels) {
		const path = [];
		let main = null;
		let unknown = 0;
		for (const st of f.path) {
			const [a, b] = [idOf[st.from] || (st.from ? null : main), idOf[st.id] || (map.screens[st.id] && st.id)];
			if (!b) continue;
			let via = [];
			if (a) {
				const src = st.evidence && readFileSync(`${MONOREPO}/${st.evidence.file}`, 'utf8', { flag: 'r' });
				const line = src?.includes(st.evidence.text) ? src.slice(0, src.indexOf(st.evidence.text)).split('\n').length : 0;
				const mid = strength(a, b) === 'ok' ? [] : !line && chain(a, b);
				if (mid) via = mid;
				else if (line) gapNote[`${a}>${b}`] = `사람이 코드에서 확인: ${st.evidence.file.replace(/^services\//, '')}:${line}`;
				else {
					gapNote[`${a}>${b}`] = st.evidence ? '근거로 적어 둔 코드가 지금 소스에 없음. 다시 확인이 필요함' : strength(a, b) === 'common' ? '공용 코드 경유로만 확인' : '코드에서 이동을 확인하지 못함';
					unknown++;
				}
				st.gap = gapNote[`${a}>${b}`] || (via.length ? `중간 화면 경유: ${via.map((id) => map.screens[id].route).join(' → ')}` : '');
			}
			if (!st.from) { path.push(...via, b); main = b; }
		}
		if (path.length) paths.push({ name: f.name, steps: path, main: f.steps.filter((st) => !st.from && idOf[st.id]).length, unknown });
	}
	const shown = {};
	return {
		stats: map.stats,
		parts: map.parts,
		places: map.places,
		index: map.index,
		commonUnresolved: map.commonUnresolved,
		routeGaps: map.routeGaps,
		screens: Object.values(map.screens).map((m) => {
			const v = byCapture[m.capture];
			const cases = v ? v.groups.flatMap((g) => g.cases) : [];
			const names = [...new Set([...m.screennames, ...(v ? v.screennames.map((n) => n.name) : [])])];
			shown[m.id] = cases.some((c) => c.shot);
			return { ...m, tests: testcases[m.id] || null, skip: shown[m.id] ? null : excluded[m.id] || null, title: v?.title || '', cases: cases.length, shot: cases.find((c) => c.shot)?.shot || null, thumb: [cases.find((c) => c.shot)?.shot].filter(Boolean).map((p) => [p.replace(/\.png$/, '.thumb.png'), p].find((x) => existsSync(`${OUT}/${x}`)))[0] || null, changed: cases.filter((c) => c.change && !c.change.isNew).length, api: v?.api || [], names: names.map((name) => ({ name, mpm: mpmState(name), ufm: ufmState(name) })) };
		}),
		paths,
		gapNote,
		// 48px of name, then a 400px screenshot or a 24px "not captured" strip; the getter runs after screens has filled "shown"
		get board() { const base = layout(map.index, 'car:/', (id) => (shown[id] ? 448 : 72), { groupOf: (id) => map.screens[id].service }); return base && mapGroups ? grouped(base, mapGroups, groupAt) : base; },
	};
})();

const eventNames = (c) =>
	(c.result?.enlog.events || []).map((e) => { const b = Object.values(e)[0]; return [b.screenname, b.eventname, b.eventnamegroup, b.customEvent?.name].filter(Boolean).join(' '); });
const docs = [
	...screens.flatMap((s) =>
		s.cases.map((c) => ({
			kind: '화면 케이스',
			title: `${s.title} / ${c.title}`,
			sub: c.when,
			href: `#${s.id}--${c.id}`,
			text: [s.title, s.route, s.screennames.join(' '), c.title, c.when, eventNames(c).join(' '), (c.result?.api || []).join(' '), c.result?.text].join(' '),
		})),
	),
	// MPM text verbatim, one doc per heading. No sub: the page shows the matching excerpt instead.
	...mpmBody.sections.map((sec) => {
		const linked = Object.entries(mpm.screens).filter(([, m]) => m.sections.some((x) => x.url === sec.url)).map(([name]) => name);
		return { kind: '정책 본문', title: `${sec.mpm} ${sec.heading}`, href: sec.url, text: [sec.mpm, sec.heading, sec.text, linked.length ? `연결된 화면: ${linked.join(', ')}` : ''].join(' ') };
	}),
	...(mapView?.screens || []).filter((m) => !m.capture).map((m) => ({ kind: '화면 (지도)', title: `${m.service} ${m.route}`, sub: m.file, href: `#map=${encodeURIComponent(m.id)}`, text: [m.service, m.route, m.file, m.names.map((n) => n.name).join(' ')].join(' ') })),
	...glossary.map((g) => ({
		kind: g.verified ? '용어' : '용어 (확인 필요)',
		title: g.term,
		sub: `${g.meaning} 출처: ${g.source}`,
		href: g.url,
		text: [g.term, ...g.aliases, g.meaning, g.mpm].join(' '),
	})),
];

// Runs in the page. Kept as a real function (inlined with toString) so it needs no template escaping.
function app(SCREENS, FUNNELS, DOCS, GLOSSARY, search, SUMMARY, LABEL, MAP) {
	const h = (tag, props, ...kids) => {
		const el = document.createElement(tag);
		// link and image addresses come from fetched documents (Confluence, Figma), so one that would run script is dropped
		for (const [k, v] of Object.entries(props || {})) if (v != null && v !== false && !((k === 'href' || k === 'src') && /^\s*(javascript|vbscript|data:(?!image\/))/i.test(v))) el.setAttribute(k, v);
		el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
		return el;
	};
	const $ = (id) => document.getElementById(id);
	const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((x) => x != null && x !== false));
	const allCases = (s) => s.groups.flatMap((g) => g.cases);
	const state = (st) => h('span', { class: `state ${st.state}` }, st.url ? h('a', { href: st.url, target: '_blank', rel: 'noreferrer' }, st.label) : st.label);
	// part.html is built by toHtml in mpm.mjs: structure tags only, no attributes beyond cell spans
	const prose = (part) => { const el = h('div', { class: 'prose' }); part.html ? (el.innerHTML = part.html) : el.append(part.text || '(본문 없음)'); return el; };
	// a case asked for by an old "상세" address or a search result; the panel opens on it once
	let wantCase = null;

	// the detail tab and the map's side panel show the same two blocks, so both are built here
	const policyOf = (s) => [
			h('h3', null, '정책', h('span', { class: 'dim' }, ' 이 화면에 연결된 MPM 절')),
			s.policies.length
				? s.policies.map((p) =>
						h('details', null, h('summary', null, h('span', { class: 'tag' }, p.mpm), ' ', p.title),
							p.parts.length ? p.parts.map((part) => [part.heading !== p.title && h('h4', null, part.heading), prose(part)]) : h('p', { class: 'dim' }, '본문을 읽어 오지 못했습니다.'),
							h('a', { href: p.url, target: '_blank', rel: 'noreferrer' }, 'Confluence에서 원문 열기')))
				: h('p', { class: 'empty' }, 'MPM 매핑표에 이 화면의 screenname이 없습니다. 정책 문서와 연결되지 않은 화면입니다.'),
	];
	// The metrics are what most readers come for, so they are set larger and darker than the rest: the name of each metric
	// first, what kind it is as a coloured chip, and the raw log keys under plain labels (the key itself stays as a tooltip).
	const chip = (kind) => h('span', { class: `chip ${/화면|레이어/.test(kind) ? 'view' : /클릭/.test(kind) ? 'click' : 'etc'}` }, kind);
	// ponytail: long values (an image address as a banner's attributes) are cut on screen; the CSV keeps them whole
	const val = (v) => { const t = typeof v === 'object' ? JSON.stringify(v) : String(v); return t.length > 90 ? t.slice(0, 90) + '…' : t; };
	// the fields under the names the analysis team uses (screenname, eventnamegroup, eventname, hit, param), not translated
	const kv = (pairs) => (pairs.length ? h('ul', { class: 'kv' }, pairs.map(([k, v, from]) => h('li', { class: from ? 'from' : null, title: from || null }, h('span', { class: `k ${['screenname', 'eventnamegroup', 'eventname', 'hit'].includes(k) ? k : 'param'}` }, k), h('span', { class: 'v' }, val(v))))) : null);
	const flagsOf = (list) => (list.length ? h('p', { class: 'flags' }, list.map((f) => h('span', { class: 'flag' }, `규칙 확인: ${f}`))) : null);
	const jsonOf = (t) => { try { const o = JSON.parse(t); return o && typeof o === 'object' ? o : { param: t }; } catch { return { param: t }; } };
	const linksOf = (s) => h('div', { class: 'mlinks' }, s.screennames.map((n) => [
		s.screennames.length > 1 ? h('h4', null, n.name) : null,
		n.fired ? null : h('p', { class: 'dim' }, '찍어 둔 상태에서는 기록되지 않는 이름입니다.'),
		h('dl', null, h('dt', null, 'MPM'), h('dd', null, state(n.mpm)), h('dt', null, 'UFM'), h('dd', null, state(n.ufm))),
	]));
	const openParts = new Set();
	// dataTalkView sets the page's screenname and param, and every later metric on the page (CLICK, ACTION, layer VIEW) carries them
	const pageOf = (c) => c.events.findLast((e) => e.kind === '화면' && e.screenname) || null;
	const INHERIT = '화면 VIEW에서 이어받는 값';
	const fieldsOf = (e, page) => [
		e.screenname ? ['screenname', e.screenname] : page && page !== e ? ['screenname', page.screenname, INHERIT] : null,
		e.eventnamegroup ? ['eventnamegroup', e.eventnamegroup] : null,
		e.eventname ? ['eventname', e.eventname] : null,
		e.hit ? ['hit', e.hit] : null,
		...Object.entries(e.param).map(([k, v]) => [k, v]),
		...(page && page !== e ? Object.entries(page.param).filter(([k]) => !(k in e.param)).map(([k, v]) => [k, v, INHERIT]) : []),
	].filter(Boolean);
	const metricsOf = (s, c) => {
		const page = pageOf(c);
		const of = (type) => c.events.filter((e) => e.type === type);
		const list = (events) => h('ul', { class: 'mlist' }, events.map((e) => h('li', null, chip(e.kind), h('strong', { class: 'mname' }, e.name || e.group || '이름 없이 기록됨'), kv(fieldsOf(e, page)), flagsOf(e.flags))));
		// closed until asked for; what the reader opened stays open while they move between states and screens
		const part = (name, n, body) => {
			const el = h('details', { class: 'mpart', open: openParts.has(name) ? '' : null }, h('summary', null, h('h3', null, `${name} 지표`, h('span', { class: 'count' }, n))), body);
			el.ontoggle = () => (el.open ? openParts.add(name) : openParts.delete(name));
			return el;
		};
		const clicks = c.clicks.map((t) => ({ ...t, more: { ...(t.param ? jsonOf(t.param) : {}), ...Object.fromEntries(Object.entries(t).filter(([k]) => !['text', 'eventname', 'eventnamegroup', 'hit', 'param', 'screenname'].includes(k))) },
			flags: [/[가-힣]/.test(t.hit || '') ? 'hit에 한글' : null, t.screenname ? `screenname을 속성으로 직접 지정 (${t.screenname})` : null].filter(Boolean) }))
			.sort((a, b) => (a.eventnamegroup || '\uffff').localeCompare(b.eventnamegroup || '\uffff'));
		const others = [...new Set(c.events.map((e) => e.type))].filter((t) => !['VIEW', 'ACTION', 'CLICK'].includes(t));
		return h('div', { class: 'mx' },
			page
				? h('div', { class: 'mpage' }, h('p', null, '이 상태의 화면 값', h('span', { class: 'dim' }, ' 아래 CLICK·ACTION 지표에 함께 기록됩니다')), kv([['screenname', page.screenname], ...Object.entries(page.param)]))
				: h('p', { class: 'mnone' }, '이 상태에서는 screenname이 있는 화면 VIEW가 기록되지 않아, CLICK·ACTION에 함께 붙는 값을 알 수 없습니다.'),
			part('VIEW', of('VIEW').length, of('VIEW').length ? list(of('VIEW')) : h('p', { class: 'mnone' }, '이 상태에서 기록된 VIEW 지표가 없습니다.')),
			of('ACTION').length ? part('ACTION', of('ACTION').length, list(of('ACTION'))) : null,
			of('CLICK').length || clicks.length
				? part('CLICK', of('CLICK').length + clicks.length, [
					of('CLICK').length ? [h('h4', null, '이 상태를 만들면서 실제로 기록된 것', h('span', { class: 'count' }, of('CLICK').length)), list(of('CLICK'))] : null,
					clicks.length ? [
						h('p', { class: 'dim' }, '속성으로 선언된 클릭입니다. eventname이 비어 있어도 누르면 CLICK으로 전송됩니다.'),
						h('table', { class: 'mclick' }, h('thead', null, h('tr', null, h('th', null, '누르는 곳'), h('th', { class: 'eventnamegroup' }, 'eventnamegroup'), h('th', { class: 'eventname' }, 'eventname'), h('th', null, 'hit · param'))),
							h('tbody', null, clicks.map((t) => h('tr', null,
								h('th', null, t.text || h('span', { class: 'none' }, '글자 없는 버튼')),
								h('td', null, t.eventnamegroup || h('span', { class: 'none' }, '–')),
								h('td', null, t.eventname ? h('strong', null, t.eventname) : h('span', { class: 'none' }, '지정 없음')),
								h('td', null, kv([t.hit ? ['hit', t.hit] : null, ...Object.entries(t.more)].filter(Boolean)), flagsOf(t.flags)))))),
					] : null])
				: null,
			others.map((t) => part(t, of(t).length, list(of(t)))),
		);
	};
	const historyOf = (s) => {
		const ym = (d) => d.slice(0, 7).replace('-', '.');
		return [
			h('p', { class: 'dim' }, `이 화면의 코드 ${s.historyFiles}개 파일을 고친 티켓, 최근순`),
			s.timeline.length
				? h('ol', { class: 'timeline' }, s.timeline.map((t, i) => [
						t.key && t.to.slice(0, 4) !== s.timeline[i - 1]?.to.slice(0, 4) && h('li', { class: 'year' }, t.to.slice(0, 4) || '날짜 없음'),
						h('li', null,
							h('span', { class: 'when' }, t.from && ym(t.from) !== ym(t.to) ? `${ym(t.from)} – ${ym(t.to)}` : ym(t.to)),
							t.key
								? [h('a', { href: `https://encar.atlassian.net/browse/${t.key}`, target: '_blank', rel: 'noreferrer' }, t.key), t.type && h('span', { class: 'tag' }, t.type), h('span', { class: 'block' }, t.summary || 'Jira에서 제목을 읽지 못했습니다.')]
								: h('span', { class: 'block' }, '티켓 번호 없이 올라간 커밋'),
							t.cited.length ? h('span', { class: 'dim block' }, `정책 문서가 언급: ${t.cited.join(', ')}`) : null,
							t.commits.length
								? h('details', null, h('summary', null, `커밋 ${t.commits.length}건`), h('ul', null, t.commits.map((c) => h('li', null, h('span', { class: 'dim' }, c.date), ' ', c.subject))))
								: h('span', { class: 'dim block' }, '이 화면 코드에서는 커밋을 찾지 못했습니다.')),
					]))
				: h('p', { class: 'dim' }, '커밋 기록이 없습니다. npm run history 를 실행하세요.'),
			s.pages.length ? h('ul', { class: 'plain' }, s.pages.map((p) => h('li', null, h('a', { href: p.url, target: '_blank', rel: 'noreferrer' }, p.title), h('span', { class: 'dim block' }, `마지막 수정 ${p.updatedAt}, 버전 ${p.version}`)))) : null,
		];
	};
	const devOf = (s) => {
		return (
			h('dl', null, h('dt', null, '경로'), h('dd', null, s.route), h('dt', null, '소스'), h('dd', null, s.source), h('dt', null, '부르는 API'), h('dd', null, h('ul', { class: 'plain' }, s.api.map((a) => h('li', null, a)))),
				s.unmocked.length ? [h('dt', null, '응답 미정의로 차단된 호출'), h('dd', { class: 'empty' }, s.unmocked.join(', '))] : null)
		);
	};
	// what differs from the master run (a branch) or from the capture before the latest update; older updates fold below
	const changeBox = (s, c, x) => h('div', { class: 'change' },
		h('strong', null, x.label),
		x.why ? h('p', { class: 'why' }, '다시 찍은 이유: ', x.why) : null,
		x.commits?.length ? h('ul', { class: 'plain commits' }, x.commits.map((k) => h('li', null, `${k.date} ${k.subject}`))) : null,
		h('ul', null,
			x.textGone ? h('li', null, '사라진 글자: ', h('del', null, x.textGone)) : null,
			x.textNew ? h('li', null, '새로 생긴 글자: ', h('ins', null, x.textNew)) : null,
			x.metricGone.map((m) => h('li', null, '사라진 지표: ', h('del', null, m))),
			x.metricNew.map((m) => h('li', null, '새로 생긴 지표: ', h('ins', null, m))),
			x.pixels && !x.textGone && !x.textNew ? h('li', null, '글자는 같고 화면 모양만 다릅니다.') : null),
		x.before ? h('details', null, h('summary', null, '이전 화면 보기'), h('img', { class: 'shot', src: x.before, alt: `${s.name}, ${c.title}, 이전 화면` })) : null);
	const changeOf = (s, c) => [
		c.change && !c.change.isNew ? changeBox(s, c, c.change) : null,
		c.older?.length ? h('details', { class: 'older' }, h('summary', null, `지난 변경 ${c.older.length}건`), c.older.map((x) => changeBox(s, c, x))) : null,
	];

	const mhref = (path) => '#map=' + path.map(encodeURIComponent).join('|');
	let renderMap = null, renderBoard = null, bhref = (id) => mhref([id]);
	if (MAP) {
		const byId = Object.fromEntries(MAP.screens.map((s) => [s.id, s]));
		const out = {};
		const inc = {};
		// the index is prepared by src/map.mjs; here it only gets the code location attached
		const P = MAP.places;
		for (const [id, ix] of Object.entries(MAP.index)) {
			out[id] = [
				...ix.out.map((o) => ({ ...P[o.at], from: id, to: o.to, external: null, kind: o.kind, sharedBy: o.n })),
				...ix.ext.map((o) => ({ ...P[o.at], from: id, to: null, external: o.to, kind: 'external', sharedBy: o.n })),
				...ix.un.map((at) => ({ ...P[at], from: id, to: null, external: null, kind: 'unresolved', sharedBy: 1 })),
			];
			inc[id] = ix.in.map((o) => ({ ...P[o.at], from: o.from, to: id, external: null, kind: o.kind, sharedBy: o.n }));
		}
		const RANK = ['observed', 'direct', 'shared', 'common', 'external'];
		const kindLabel = (e) => ({ observed: '캡처에서 확인', direct: '이 화면의 코드', shared: `${e.sharedBy}개 화면이 함께 쓰는 코드`, common: `공용 코드 경유 (${e.sharedBy}개 화면)`, external: '다른 서비스' })[e.kind];
		// strongest evidence per destination
		const best = (edges, key) => {
			const pick = {};
			for (const e of edges) if (e[key] && (!pick[e[key]] || RANK.indexOf(e.kind) < RANK.indexOf(pick[e[key]].kind))) pick[e[key]] = e;
			return Object.values(pick).sort((a, b) => RANK.indexOf(a.kind) - RANK.indexOf(b.kind) || a[key].localeCompare(b[key]));
		};
		const picked = () => (location.hash.startsWith('#map=') ? location.hash.slice(5).split('|').map(decodeURIComponent).filter((id) => byId[id]) : []);
		const order = (a, b) => (a.kind !== 'page') - (b.kind !== 'page') || (b.id === 'car:/') - (a.id === 'car:/') || a.service.localeCompare(b.service) || a.route.localeCompare(b.route);
		const item = (s, path, current, note) =>
			h('li', null, h('a', { href: mhref(path), 'aria-current': current ? 'true' : null },
				h('span', { class: 'svc' }, s.service), h('span', { class: 'route' }, s.route),
				h('span', { class: 'dim meta' }, s.kind === 'redirect' ? '다른 주소로 넘기는 라우트' : s.cases ? `● 스크린샷 ${s.cases}` : s.skip ? '– 그릴 화면 없음' : '○ 스크린샷 없음', s.changed ? h('span', { class: 'changed' }, `변경 ${s.changed}`) : null),
				note ? h('span', { class: 'dim meta' }, note) : null));
		const where = (e) => h('code', null, e.line ? `${e.file.replace(/^services\//, '')}:${e.line}` : e.file);
		const outside = (x) => x.replace(':', ' ');
		const all = (pick) => {
			// every word typed must appear somewhere in the screen's service, path, file, title or screennames
			const words = $('mq').value.toLowerCase().split(/\s+/).filter(Boolean);
			const list = MAP.screens.filter((s) => { const hay = [s.service, s.route, s.file, s.title, ...s.names.map((n) => n.name)].join(' ').toLowerCase(); return words.every((w) => hay.includes(w)); }).sort(order);
			return h('section', { class: 'col' }, h('h3', null, '전체 화면 ', h('span', { class: 'dim' }, `${list.length}개`)),
				list.length ? h('ol', null, list.map((s) => item(s, [s.id], s.id === pick))) : h('p', { class: 'dim note' }, '찾는 화면이 없습니다. 경로, screenname, 파일 이름의 일부로 찾습니다.'));
		};
		const nextOf = (path, pick) => {
			const from = byId[path.at(-1)];
			const edges = out[from.id] || [];
			const to = best(edges.filter((e) => e.to), 'to');
			const main = to.filter((e) => e.kind !== 'common');
			const common = to.filter((e) => e.kind === 'common');
			const ext = best(edges.filter((e) => e.kind === 'external'), 'external');
			const un = Object.values(Object.fromEntries(edges.filter((e) => e.kind === 'unresolved').map((e) => [`${e.file}:${e.line}`, e])));
			const row = (e) => item(byId[e.to], [...path, e.to], e.to === pick, kindLabel(e));
			return h('section', { class: 'col' }, h('h3', null, from.route, h('span', { class: 'dim' }, ' 다음')),
				// a saved path can list a step the code does not lead to; show it, and say so
				pick && !to.some((e) => e.to === pick && e.kind !== 'common') ? h('ol', null, item(byId[pick], [...path, pick], true, MAP.gapNote[`${from.id}>${pick}`] || '코드에서 이동을 확인하지 못함')) : null,
				main.length ? h('ol', null, main.map(row)) : null,
				common.length ? h('details', { open: common.some((e) => e.to === pick) ? '' : null }, h('summary', null, `공용 코드 경유 ${common.length}`), h('p', { class: 'dim note' }, '여러 화면이 함께 쓰는 코드에 있는 이동입니다. 이 화면에서 실제로 쓰는지는 확인하지 못했습니다.'), h('ol', null, common.map(row))) : null,
				ext.length ? h('details', null, h('summary', null, `↗ 다른 서비스로 ${ext.length}`), h('ul', { class: 'ext' }, ext.map((e) => h('li', null, outside(e.external), h('span', { class: 'dim meta' }, e.sharedBy > 5 ? `공용 코드 경유 (${e.sharedBy}개 화면)` : e.sharedBy > 1 ? `${e.sharedBy}개 화면이 함께 쓰는 코드` : '이 화면의 코드'))))) : null,
				un.length ? h('details', null, h('summary', null, `목적지 확인 못 함 ${un.length}곳`), h('p', { class: 'dim note' }, '이동하는 코드는 있지만 목적지가 변수나 함수라 읽지 못했습니다.'), h('ul', { class: 'un' }, un.map((e) => h('li', null, where(e), h('span', { class: 'dim block' }, e.raw))))) : null,
				from.back ? h('p', { class: 'dim note' }, '뒤로 가기(router.back)가 있습니다. 돌아가는 곳은 코드에 적혀 있지 않습니다.') : null,
				!edges.length && !from.back ? h('p', { class: 'dim note' }, '코드에서 읽은 이동이 없습니다.') : null);
		};
		const summary = (s, link = mhref) => {
			const from = best(inc[s.id] || [], 'from');
			const goes = [...best((out[s.id] || []).filter((e) => e.to), 'to'), ...best((out[s.id] || []).filter((e) => e.external), 'external')];
			// read by planners, designers and QA more than by developers: what the screen is and where it leads first, code facts last
			const name = (id) => byId[id].title || byId[id].route;
			const v = SCREENS.find((x) => x.id === s.capture), v0 = v && (allCases(v).find((c) => c.id === wantCase) || allCases(v)[0]);
			wantCase = null;
			const caseInfo = (c) => [h('p', { class: 'when' }, c.when), c.note ? h('p', { class: 'note' }, c.note) : null, c.error ? h('p', { class: 'empty' }, `찍지 못했습니다: ${c.error}`) : null, changeOf(v, c)];
			const caseMetrics = (c) => [h('p', { class: 'dim' }, `"${c.title}" 상태 기준입니다. 위 그림에서 다른 상태를 고르면 바뀝니다.`), h('div', { class: 'same' }, metricsOf(v, c))];
			// one shared enlarged view: the shot at about phone size, a click on it doubles it
			const zoomable = (el, src, title) => {
				el.onclick = () => {
					let box = $('zoom');
					if (!box) { box = document.body.appendChild(h('dialog', { id: 'zoom', 'aria-label': '크게 보기' })); box.onclick = (e) => { if (e.target === box) box.close(); }; }
					const img = h('img', { src, alt: title, title: '누르면 더 크게 / 원래대로' });
					img.onclick = () => box.classList.toggle('big');
					const close = h('button', { type: 'button', class: 'close', 'aria-label': '닫기', title: '닫기' }, '✕');
					close.onclick = () => box.close();
					box.classList.remove('big');
					fill(box, h('div', { class: 'bar' }, h('strong', null, title), close), img);
					box.showModal();
				};
				return el;
			};
			// a row with a captured state can show it: that picks the state in the row of shots above and scrolls it into view
			const testsOf = (s, v) => {
				const ids = v ? allCases(v).map((c) => c.id) : [];
				const n = (k) => s.tests.filter((t) => t.kind === k).length;
				return [
					h('p', { class: 'dim' }, `정상 ${n('정상')}개 · 예외 ${n('예외')}개. 화면 코드를 읽고 쓴 것이라, 각 케이스 아래에 근거가 된 코드 위치가 있습니다.`),
					h('ol', { class: 'tcs' }, s.tests.map((t, i) => {
						const at = ids.indexOf(t.case);
						const show = at < 0 ? h('span', { class: 'noshot' }, '스크린샷 없음') : h('button', { type: 'button', class: 'show' }, '화면 보기');
						if (at >= 0) show.onclick = () => { const b = show.closest('.msum').querySelectorAll('.strip .state')[at]; b.click(); b.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); };
						return h('li', { class: t.kind === '예외' ? 'bad' : 'ok' },
							h('div', { class: 'top' }, h('span', { class: 'no' }, `TC-${String(i + 1).padStart(2, '0')}`), h('span', { class: `chip ${t.kind === '예외' ? 'bad' : 'click'}` }, t.kind), h('strong', null, t.title), show),
							h('dl', null, h('dt', null, '사전 조건'), h('dd', null, t.given), h('dt', null, '절차'), h('dd', null, t.steps), h('dt', null, '기대 결과'), h('dd', { class: 'expect' }, t.expect)),
							t.check ? h('p', { class: 'check' }, `확인 필요: ${t.check}`) : null,
							h('p', { class: 'at' }, `근거 ${t.at}`));
					})),
				];
			};
			const strip = (v, v0) => {
				const el = h('div', { class: 'strip' }, allCases(v).map((c) => {
					const b = h('button', { type: 'button', class: 'state', 'aria-pressed': c === v0 ? 'true' : 'false' },
						c.error ? h('span', { class: 'failed' }, '찍지 못함') : h('img', { src: c.shot, alt: `${v.name}, ${c.title}`, loading: 'lazy', draggable: 'false' }), h('span', { class: 'cap' }, c.title, c.change && !c.change.isNew ? h('span', { class: 'changed' }, '변경') : null));
					b.onclick = () => { for (const x of el.querySelectorAll('.state')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); fill(el.closest('.msum').querySelector('.caseinfo'), caseInfo(c)); fill(el.closest('.msum').querySelector('.casemetrics'), caseMetrics(c)); };
					return h('div', { class: 'item' }, b, c.error ? null : zoomable(h('button', { type: 'button', class: 'zoom', 'aria-label': `${c.title} 크게 보기`, title: '크게 보기' }, '⤢'), c.shot, `${v.name} · ${c.title}`));
				}));
				// mouse drag scrolls the row; once it moves the row captures the pointer, so the release does not also pick a state
				let d = null;
				el.onpointerdown = (e) => { if (e.pointerType === 'mouse' && !e.button) d = { x: e.clientX, left: el.scrollLeft, id: e.pointerId }; };
				el.onpointermove = (e) => {
					if (!d || (!el.hasPointerCapture(d.id) && Math.abs(e.clientX - d.x) < 5)) return;
					el.setPointerCapture(d.id);
					el.scrollLeft = d.left - (e.clientX - d.x);
				};
				el.onpointerup = el.onpointercancel = () => (d = null);
				// opened on a state that is not the first: bring it into view once the row is on the page
				if (v0 !== allCases(v)[0]) requestAnimationFrame(() => el.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' }));
				return el;
			};
			const sec = (title, body, open = true) => h('details', { class: 'sec', open: open ? '' : null }, h('summary', null, title), body);
			return [
				h('h3', null, s.title || s.route),
				// every state of the screen side by side, the default one first; picking one shows that state's metrics below
				v ? strip(v, v0) : s.shot ? zoomable(h('img', { class: 'cover', src: s.shot, alt: `${s.title} 화면` }), s.shot, s.title) : h('p', { class: 'nocap' }, s.skip ? `보여 줄 화면이 없는 주소입니다. ${s.skip}` : s.kind === 'redirect' ? '들어오면 곧바로 다른 화면으로 넘어가는 주소라 보여 줄 화면이 없습니다.' : '아직 찍지 않은 화면입니다. 찍고 나면 스크린샷이 여기에 나옵니다.'),
				v ? h('div', { class: 'caseinfo' }, caseInfo(v0)) : null,
				sec('지표 및 정책', v
					? [h('div', { class: 'casemetrics' }, caseMetrics(v0)), h('div', { class: 'same policy' }, policyOf(v))]
					: h('p', { class: 'dim' }, '아직 찍지 않은 화면이라 지표와 정책을 보여 줄 수 없습니다.')),
				// ponytail: QA test cases hidden for now (user, 2026-12-14); drop `false &&` to show again
				false && s.tests ? sec(`테스트 케이스 ${s.tests.length}개`, testsOf(s, v), false) : null,
				sec(`이 화면으로 들어오는 화면 ${from.length}개`,
					from.length ? h('ul', { class: 'moves' }, from.map((e) => h('li', null, h('a', { href: link([e.from, s.id]), title: `${byId[e.from].service} ${byId[e.from].route}` }, name(e.from))))) : h('p', { class: 'dim' }, '이 화면으로 오는 길을 찾지 못했습니다. 알림톡·광고 같은 바깥 링크나 앱에서 바로 열리는 화면일 수 있습니다.'), false),
				sec(`이 화면에서 갈 수 있는 곳 ${goes.length}개`,
					goes.length ? h('ul', { class: 'moves' }, goes.map((e) => h('li', null, e.to ? h('a', { href: link([s.id, e.to]), title: `${byId[e.to].service} ${byId[e.to].route}` }, name(e.to)) : `↗ 바깥 사이트: ${outside(e.external)}`))) : h('p', { class: 'dim' }, '이 화면에서 다른 화면으로 가는 길을 찾지 못했습니다.'), false),
				v ? sec('MPM · UFM', linksOf(v)) : null,
				v ? sec('히스토리', historyOf(v), false) : null,
				v ? sec('개발 정보', h('div', { class: 'devinfo' }, devOf(v)), false) : null,
			];
		};
		const st = MAP.stats;
		$('mstats').textContent = `${st.hidden ? `비교견적 관련 화면만 표시 (그 밖의 ${st.hidden}개는 숨김) · ` : ''}화면 ${st.screens}개 (${Object.entries(st.byService).map(([k, v]) => `${k} ${v}`).join(', ')}) · 스크린샷 있는 화면 ${st.captured}개 · 화면에서 화면으로 이어진 선 ${st.links.observed + st.links.direct + st.links.shared}개, 공용 코드 경유 ${st.links.common}개 · 이동하는 코드 ${st.places.all}곳 중 목적지 확인 못 함 ${st.places.unresolved}곳`;
		fill($('mpaths'), MAP.paths.map((p) => {
			return h('a', { href: mhref(p.steps) }, p.name, h('span', { class: 'dim' }, ` ${p.main}단계${p.steps.length > p.main ? `, 중간 화면 ${p.steps.length - p.main}개` : ''}${p.unknown ? `, 이동 미확인 ${p.unknown}곳` : ''}`));
		}));
		fill($('mgaps'), h('summary', null, `지도에 넣지 못한 것: 공용 코드의 목적지 확인 못 한 이동 ${MAP.commonUnresolved.length}곳, 따라가지 못한 라우트 ${MAP.routeGaps.length}개`),
			h('p', { class: 'dim note' }, '여러 화면이 함께 쓰는 코드(6개 화면 이상)에 있고 목적지를 읽지 못한 이동입니다. 화면마다 반복해 보여 주지 않고 여기에 한 번만 적습니다.'),
			h('ul', null, MAP.commonUnresolved.map((at) => h('li', null, where(P[at]), h('span', { class: 'dim block' }, P[at].raw))), MAP.routeGaps.map((g) => h('li', null, h('code', null, `${g.file.replace(/^services\//, '')}:${g.line}`), h('span', { class: 'dim block' }, g.why)))));
		fill($('mparts'), h('summary', null, `pages 폴더 안의 부품 파일 ${MAP.parts.length}개`), h('p', { class: 'dim note' }, '다른 페이지가 불러다 쓰는 부품 파일이라 화면으로 세지 않았습니다. Next는 이 파일들도 주소로 내보냅니다.'), h('ul', null, MAP.parts.map((p) => h('li', null, h('code', null, p.file)))));
		renderMap = () => {
			const path = picked();
			const tops = [...$('cols').children].map((c) => c.scrollTop);
			fill($('cols'), all(path[0]), path.map((id, i) => nextOf(path.slice(0, i + 1), path[i + 1])));
			[...$('cols').children].forEach((c, i) => (c.scrollTop = tops[i] || 0));
			for (const c of $('cols').children) { const a = c.querySelector('[aria-current]'); if (a && (a.offsetTop < c.scrollTop || a.offsetTop > c.scrollTop + c.clientHeight - 60)) c.scrollTop = a.offsetTop - 60; }
			$('cols').scrollLeft = $('cols').scrollWidth;
			fill($('msum'), path.length ? summary(byId[path.at(-1)]) : h('p', { class: 'dim' }, '왼쪽에서 화면을 고르면 그 화면의 지표, API, 정책 연결, 들어오고 나가는 이동이 여기에 나옵니다.'));
		};
		$('mq').oninput = renderMap;

		// ---- the board: the same map drawn as one big page starting at car home, dragged and zoomed like a design file ----
		if (MAP.board) {
			const B = MAP.board, pos = Object.fromEntries(B.nodes.map((n) => [n.id, n]));
			const board = $('board'), plane = $('plane'), view = { x: 0, y: 0, k: 1 };
			// screens car home leads to are the map ("#map"); the ones nothing leads to are gathered on their own menu ("#rest")
			const part = () => (location.hash.startsWith('#rest') ? 'rest' : 'map');
			const hasRest = B.nodes.some((n) => n.rest), y0 = B.restTop ?? Math.min(...(B.sections || []).map((g) => g.y), B.height), area = () => (part() === 'rest' ? { top: y0, h: B.height - y0 } : { top: 0, h: hasRest ? y0 - (B.regions ? 600 : 190) : B.height });
			$('v-rest').hidden = !hasRest;
			bhref = (id) => (pos[id] ? (pos[id].rest ? '#rest:' : '#map:') + encodeURIComponent(id) : mhref([id]));
			// a move listed in the summary selects its other end on the board, or opens the list when that screen is not on it
			const link = (path) => bhref(path.find((id) => id !== sel()) || path.at(-1));
			const sel = () => { const id = decodeURIComponent(location.hash.slice(location.hash.indexOf(':') + 1)); return pos[id] ? id : null; };
			// --k lets the group names keep a readable size on screen however far out the board is; data-zoom moves them over their group when far
			const apply = () => { plane.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`; plane.style.setProperty('--k', view.k); board.dataset.zoom = view.k < 0.22 ? 'far' : 'near'; };
			const zoom = (f, cx = board.clientWidth / 2, cy = board.clientHeight / 2) => {
				const k = Math.min(2, Math.max(0.05, view.k * f));
				view.x = cx - ((cx - view.x) * k) / view.k;
				view.y = cy - ((cy - view.y) * k) / view.k;
				view.k = k;
				apply();
			};
			const center = (n) => { view.x = board.clientWidth / 2 - (n.x + n.w / 2) * view.k; view.y = board.clientHeight / 2 - (n.y + n.h / 2) * view.k; apply(); };
			const toStart = () => { view.k = 1; center(pos[B.start]); view.x = 48; if (part() === 'rest') view.y = 120 - y0; apply(); };
			const fit = () => { const a = area(); view.k = Math.min(board.clientWidth / (B.width + 96), board.clientHeight / (a.h + 160)); view.x = (board.clientWidth - B.width * view.k) / 2; view.y = (100 - a.top) * view.k; apply(); };
			const wire = (a, b, cls) => { const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2; return `<path class="${cls}" d="M${x1} ${y1}C${x1 + 70} ${y1} ${x2 - 70} ${y2} ${x2} ${y2}"/>`; };
			let drawn = false, was = null;
			const trail = [];
			let goingBack = false;
			renderBoard = () => {
				board.dataset.part = part();
				if (!drawn) {
					drawn = true;
					const main = B.nodes.filter((n) => !n.rest), depths = [...new Set(main.map((n) => n.depth))].sort((a, b) => a - b);
					fill($('nodes'),
						(B.regions ? [] : depths).map((d) => h('p', { class: 'depth main', style: `left:${main.find((n) => n.depth === d).x}px` }, d ? `${d}번 이동 · ${main.filter((n) => n.depth === d).length}개` : '시작')),
						(B.sections || []).map((g) => h('p', { class: 'depth rest', style: `left:${g.x}px;top:${g.y}px` }, `${g.label} · car 홈에서 이어지지 않는 화면 ${g.count}개`)),
						(B.regions || []).map((r) => {
							const el = h('div', { class: `region l${r.level} t${r.top % 4} ${r.rest ? 'rest' : 'main'}`, style: `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px` }, h('span', { class: 'rname' }, r.name, h('small', null, ` ${r.count}`)));
							// zoomed out, a sub-group is covered by its name: a click (not the end of a drag) opens it up to fill the free part of the board
							if (r.level === 2) el.onclick = (e) => {
								if (board.dataset.zoom !== 'far' || e.defaultPrevented) return;
								const room = board.clientWidth - ($('bsum').hidden ? 0 : $('bsum').offsetWidth + 24);
								view.k = Math.min(1, Math.max(0.25, Math.min(room / (r.w + 120), board.clientHeight / (r.h + 120))));
								view.x = room / 2 - (r.x + r.w / 2) * view.k;
								view.y = Math.max(40 - r.y * view.k, board.clientHeight / 2 - (r.y + r.h / 2) * view.k);
								apply();
							};
							return el;
						}),
						B.nodes.map((n) => { const s = byId[n.id]; return h('a', { class: n.rest ? 'node rest' : 'node main', href: bhref(n.id), 'data-id': n.id, draggable: 'false', style: `left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px` },
							h('span', { class: 'name', title: `${s.service} ${s.route}` }, h('span', null, s.title || s.route), s.changed ? h('span', { class: 'changed', title: `달라진 케이스 ${s.changed}개` }, `변경 ${s.changed}`) : null),
							s.shot ? h('img', { src: s.thumb || s.shot, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' }) : s.skip ? h('span', { class: 'empty skip', title: s.skip }, `보여 줄 화면 없음 · ${s.skip}`) : h('span', { class: 'empty' }, s.kind === 'redirect' ? '곧바로 다른 화면으로 넘어가는 주소' : s.kind === 'other' ? '오류 안내·사이트맵 주소' : '○ 스크린샷 없음')); }));
					// numbers only, so writing the markup directly is safe
					$('wires').innerHTML = B.nodes.filter((n) => n.parent).map((n) => wire(pos[n.parent], n, n.rest ? 'rest' : 'main')).join('');
				}
				if (was !== part()) {
					was = part();
					// the map opens showing all of it; the gathered view has too many screens for that and opens at its first one
					part() === 'rest' ? toStart() : fit();
				}
				const id = sel(), n = pos[id];
				for (const a of $('nodes').querySelectorAll('.node')) a.setAttribute('aria-current', a.dataset.id === id ? 'true' : 'false');
				$('bsum').hidden = !id;
				// the screens opened one after another in the panel, so "back" returns to the one before; closing the panel starts over
				if (!id) trail.length = 0;
				else if (goingBack) trail.pop();
				else if (trail.at(-1) !== id) trail.push(id);
				goingBack = false;
				fill($('bsum'), id ? [h('a', { class: 'close', href: '#' + part(), 'aria-label': '닫기', title: '닫기' }, '✕'), trail.length > 1 ? h('a', { class: 'back', href: bhref(trail.at(-2)), 'aria-label': '이전에 보던 화면으로', title: `이전에 보던 화면: ${byId[trail.at(-2)].title || byId[trail.at(-2)].route}` }, '←') : null, summary(byId[id], link)] : []);
				for (const a of $('bsum').querySelectorAll('.back')) a.onclick = () => (goingBack = true);
				$('bsum').scrollTop = 0;
				if (!n) return;
				// a screen picked from the summary may be off screen; one picked by clicking it is already in view
				const left = n.x * view.k + view.x, top = n.y * view.k + view.y, room = board.clientWidth - (board.clientWidth > 900 ? $('bsum').offsetWidth + 24 : 0);
				if (left < 0 || top < 0 || left + n.w * view.k > room || top > board.clientHeight - 60) { center(n); view.x -= (board.clientWidth - room) / 2; apply(); }
			};
			$('b-in').onclick = () => zoom(1.25);
			$('b-out').onclick = () => zoom(0.8);
			$('b-fit').onclick = fit;
			board.addEventListener('wheel', (e) => {
				if (e.target.closest('#bsum, #bgrip')) return;
				e.preventDefault();
				const r = board.getBoundingClientRect();
				if (e.ctrlKey || e.metaKey) return zoom(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
				view.x -= e.deltaX;
				view.y -= e.deltaY;
				apply();
			}, { passive: false });
			// ponytail: one-pointer drag only; two-finger pinch on a touch screen is not handled, the + and − buttons cover it
			let drag = null, moved = false;
			// the panel's width is the reader's own choice, so it is kept in this browser only
			const grip = $('bgrip'), want = (v) => { v ? board.style.setProperty('--bwant', v) : board.style.removeProperty('--bwant'); try { v ? localStorage.setItem('bw', v) : localStorage.removeItem('bw'); } catch {} };
			try { if (/^\d+px$/.test(localStorage.getItem('bw'))) board.style.setProperty('--bwant', localStorage.getItem('bw')); } catch {}
			grip.onpointerdown = (e) => { grip.setPointerCapture(e.pointerId); grip.classList.add('on'); };
			grip.onpointermove = (e) => { if (grip.hasPointerCapture(e.pointerId)) want(Math.round(board.getBoundingClientRect().right - 12 - e.clientX) + 'px'); };
			grip.onpointerup = grip.onpointercancel = () => grip.classList.remove('on');
			grip.ondblclick = () => want('');
			grip.onkeydown = (e) => { const d = { ArrowLeft: 40, ArrowRight: -40 }[e.key]; if (d) want($('bsum').offsetWidth + d + 'px'); };
			board.onpointerdown = (e) => { if (e.button || e.target.closest('#bsum, #bgrip')) return; moved = false; drag = { x: e.clientX - view.x, y: e.clientY - view.y, sx: e.clientX, sy: e.clientY }; };
			board.onpointermove = (e) => {
				if (!drag || (!moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5)) return;
				if (!moved) { moved = true; board.setPointerCapture(e.pointerId); }
				view.x = e.clientX - drag.x;
				view.y = e.clientY - drag.y;
				apply();
			};
			board.onpointerup = board.onpointercancel = () => (drag = null);
			addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('boardview').hidden && !$('bsum').hidden && !document.querySelector('dialog[open]')) $('bsum').querySelector('.close').click(); });
			// the click that ends a drag must not also pick the screen under the pointer
			board.addEventListener('click', (e) => { if (moved) e.preventDefault(); moved = false; }, true);
			board.ondragstart = (e) => e.preventDefault();
			// keyboard focus on a screen outside the view makes the browser scroll the box; turn that scroll into a move of the page
			board.onscroll = () => { if (!board.scrollLeft && !board.scrollTop) return; view.x -= board.scrollLeft; view.y -= board.scrollTop; board.scrollLeft = board.scrollTop = 0; apply(); };
		}
	}
	$('views').hidden = !MAP;
	function route() {
		if (!MAP) return;
		// an old "상세" address (#<capture>--<case>: search results, saved links) or no address opens that screen and state on the map
		if (!/^#(map|rest)/.test(location.hash)) {
			const [sid, cid] = decodeURIComponent(location.hash.slice(1)).split('--');
			const here = MAP.screens.find((x) => x.capture === sid);
			wantCase = cid || null;
			return location.replace(here ? bhref(here.id) : '#map');
		}
		// "#map" and "#map:<screen>" are the board, "#map=<path>" is the list; without a board the list takes all three
		const onList = location.hash.startsWith('#map') && (!renderBoard || location.hash.startsWith('#map='));
		const onRest = !!renderBoard && location.hash.startsWith('#rest');
		$('mapview').hidden = !onList;
		$('boardview').hidden = onList;
		$('v-map').setAttribute('aria-current', onRest ? 'false' : 'page');
		$('v-rest').setAttribute('aria-current', onRest ? 'page' : 'false');
		return onList ? renderMap() : renderBoard();
	}
	// Excel opens these directly: BOM for Korean, and a leading quote so a cell starting with = + - @ is never run as a formula
	const save = (name, rows) => {
		const cell = (v) => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
		const url = URL.createObjectURL(new Blob(['\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
		h('a', { href: url, download: name }).click();
		URL.revokeObjectURL(url);
	};
	const pairs = (o) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('; ');
	const rows = () => SCREENS.flatMap((s) => s.groups.flatMap((g) => g.cases.map((c) => ({ s, g, c }))));
	$('csv-cases').onclick = () => {
		save('원소스 케이스.csv', [['화면', '경로', '묶음', '케이스', '조건', '메모', '전송되는 지표'], ...rows().map(({ s, g, c }) => [s.name, s.route, g.name, c.title, c.when, c.note, c.events.map((e) => `[${e.type}] ${e.name || e.group}`).join('\n')])]);
	};
	$('csv-metrics').onclick = () => {
		save('원소스 지표.csv', [['화면', '케이스', 'eventtype', 'screenname', 'eventnamegroup', 'eventname', 'hit', 'param', '누르는 곳', '규칙 확인'], ...rows().flatMap(({ s, c }) => {
			const page = pageOf(c);
			return [
				...c.events.map((e) => [s.name, c.title, e.type, e.screenname || (page !== e && page?.screenname) || '', e.eventnamegroup, e.eventname, e.hit, pairs({ ...(page !== e && page?.param), ...e.param }), '', e.flags.join(' / ')]),
				...c.clicks.map((t) => [s.name, c.title, 'CLICK', t.screenname || page?.screenname || '', t.eventnamegroup || '', t.eventname || '', t.hit || '', pairs({ ...page?.param, ...(t.param ? jsonOf(t.param) : {}) }), t.text, /[가-힣]/.test(t.hit || '') ? 'hit에 한글' : '']),
			];
		})]);
	};
	addEventListener('hashchange', route);
	const changed = SCREENS.flatMap(allCases).filter((c) => c.change).length;
	$('label').textContent = [LABEL && `브랜치 ${LABEL}`, SUMMARY && `${SUMMARY}, 달라진 케이스 ${changed}개`].filter(Boolean).join(' · ');
	$('b-matrix').onclick = () => $('matrix').showModal();
	// Branch controls only work when the page comes from src/server.mjs; a file opened from disk has no server to ask.
	if (location.protocol.startsWith('http')) {
		$('remote').hidden = false;
		const post = (branch) => fetch('/api/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ branch }) });
		$('branch').oninput = async () => fill($('branches'), (await (await fetch('/api/branches?q=' + encodeURIComponent($('branch').value))).json()).map((n) => h('option', { value: n })));
		$('runform').onsubmit = async (e) => {
			e.preventDefault();
			const r = await post($('branch').value);
			$('runstate').textContent = r.ok ? '줄에 넣었습니다.' : (await r.json()).error;
			if (r.ok) $('branch').value = '';
		};
		$('again').onclick = () => post(LABEL);
		$('runs').onchange = () => (location.href = $('runs').value + location.hash);
		const tick = async () => {
			const s = await (await fetch('/api/state')).json();
			fill($('runs'), s.runs.map((r) => h('option', { value: r.href, selected: r.href === location.pathname ? '' : null }, `${r.branch} (${new Date(r.capturedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })})`)));
			const fails = Object.entries(s.failed).map(([b, m]) => `${b} 실패: ${m}`);
			$('runstate').textContent = [s.current && `${s.current.branch} ${s.current.step}${s.current.done ? ` ${s.current.done}/${s.current.total}` : ''}`, s.queue.length && `대기 ${s.queue.length}건`, ...fails].filter(Boolean).join(' · ');
		};
		tick();
		setInterval(tick, 3000);
	}
	route();

	// the original sentence around the first query word that appears literally; start of the text otherwise
	const excerpt = (text, query) => {
		const at = Math.max(0, ...query.trim().split(/\s+/).map((w) => text.toLowerCase().indexOf(w.toLowerCase())).filter((i) => i >= 0).slice(0, 1));
		return (at > 70 ? '…' : '') + text.slice(Math.max(0, at - 70), at + 150) + (text.length > at + 150 ? '…' : '');
	};
	const q = $('q'), out = $('results'), note = $('qnote');
	q.addEventListener('input', () => {
		const { groups, hits } = search(DOCS, GLOSSARY, q.value);
		out.replaceChildren(...hits.map(({ doc }) => h('li', null, h('span', { class: 'tag' }, doc.kind), ' ', h('a', doc.href.startsWith('#') ? { href: doc.href } : { href: doc.href, target: '_blank', rel: 'noreferrer' }, doc.title), h('span', { class: 'dim block' }, doc.sub ?? excerpt(doc.text, q.value)))));
		const expanded = groups.filter((g) => g.entry).map((g) => g.word + ' = ' + g.entry.term + (g.entry.verified ? '' : ' (확인 필요)'));
		note.textContent = !q.value.trim() ? '' : (hits.length ? hits.length + '건' : '일치하는 항목이 없습니다. 입력한 단어가 모두 그대로 들어 있는 항목만 보여줍니다.') + (expanded.length ? ' 용어 사전 적용: ' + expanded.join(', ') : '');
		$('found').hidden = !q.value.trim();
	});
	out.addEventListener('click', (e) => { if (e.target.closest('a[href^="#"]')) $('found').hidden = true; });
}

const html = `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>원소스 화면 카탈로그</title>
<style>
:root { --paper:#EEF1F4; --surface:#FFFFFF; --ink:#111519; --dim:#5A6672; --line:#D5DBE1; --pick:#1747C9; --hit:#1B6B5A; --miss:#C8202B; --warn:#8A5A00; }
* { box-sizing:border-box; }
body { margin:0; background:var(--paper); color:var(--ink); font:14px/1.55 Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; }
a { color:inherit; text-underline-offset:3px; }
:focus-visible { outline:2px solid var(--pick); outline-offset:2px; }
h1, h2, h3, h4, p, ul, ol, dl, dd { margin:0; padding:0; }
ul, ol { list-style:none; }
.dim { color:var(--dim); font-weight:400; }
.block { display:block; font-size:13px; }
.tag { display:inline-block; font-size:12px; font-weight:700; padding:1px 7px; border-radius:4px; background:var(--paper); color:var(--dim); white-space:nowrap; }
.empty { color:var(--miss); }
.wrap { max-width:1440px; margin:0 auto; padding:0 24px; }

.top { position:sticky; top:0; z-index:5; background:var(--surface); border-bottom:1px solid var(--line); }
.top .wrap { display:flex; align-items:center; gap:24px; height:60px; }
h1 { font-size:16px; font-weight:800; white-space:nowrap; }
#funnels { display:flex; gap:4px; overflow-x:auto; }
#funnels a { padding:6px 12px; border-radius:8px; text-decoration:none; white-space:nowrap; color:var(--dim); }
#funnels a:hover { background:var(--paper); }
#funnels a[aria-current] { background:var(--ink); color:#fff; font-weight:700; }
.find { position:relative; flex:1; max-width:640px; margin-left:auto; }
.find input { width:100%; font:inherit; padding:9px 12px; border:1px solid var(--line); border-radius:8px; background:var(--paper); color:var(--ink); }
#found { position:absolute; top:calc(100% + 6px); left:0; right:0; background:var(--surface); border:1px solid var(--line); border-radius:8px; box-shadow:0 12px 32px rgb(17 21 25 / .16); padding:10px 14px; max-height:70vh; overflow:auto; }
#qnote { font-size:13px; color:var(--dim); }
#results li { padding:9px 0; border-top:1px solid var(--line); overflow-wrap:anywhere; }

#rail { display:grid; grid-auto-flow:column; grid-auto-columns:minmax(200px, 1fr); gap:28px; padding:20px 0; overflow-x:auto; }
#rail li { position:relative; }
#rail li + li::before { content:""; position:absolute; left:-20px; top:50%; width:8px; height:8px; border-top:2px solid var(--dim); border-right:2px solid var(--dim); transform:translateY(-50%) rotate(45deg); }
#rail a { display:grid; grid-template-columns:44px 1fr; column-gap:12px; align-content:center; height:100%; padding:10px 12px; border-radius:10px; border:2px solid transparent; text-decoration:none; }
#rail a:hover { background:var(--surface); }
#rail a[aria-current] { background:var(--surface); border-color:var(--pick); }
#rail img { grid-row:1 / 4; width:44px; height:66px; object-fit:cover; object-position:top; border-radius:4px; border:1px solid var(--line); }
#rail .step { font-size:12px; color:var(--dim); }
#rail li.sub::before { display:none; }
#rail li.sub a { background:transparent; border-style:dashed; border-color:var(--line); }
#rail li.sub a[aria-current] { border-style:solid; border-color:var(--pick); background:var(--surface); }
#rail a[aria-current] .step { color:var(--pick); font-weight:700; }
#rail strong { font-size:15px; line-height:1.3; }

.work { display:grid; grid-template-columns:240px 372px minmax(0, 1fr); gap:24px; align-items:start; padding-bottom:48px; }
#cases, #stage { position:sticky; top:76px; }
#stage { max-height:calc(100vh - 92px); overflow:auto; }
#cases { max-height:calc(100vh - 92px); overflow:auto; padding-right:4px; }
.group + .group { margin-top:18px; }
.group h3 { font-size:13px; padding:0 8px 6px; }
#cases a { display:grid; grid-template-columns:36px 1fr; gap:10px; align-items:center; padding:6px 8px; border-radius:8px; text-decoration:none; line-height:1.35; }
#cases a:hover { background:var(--surface); }
#cases a[aria-current] { background:var(--pick); color:#fff; }
.thumb { width:36px; height:54px; object-fit:cover; object-position:top; border-radius:3px; border:1px solid var(--line); background:var(--surface); }
.thumb.failed { display:grid; place-items:center; font-size:11px; color:var(--miss); }

.pager { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; font-size:13px; }
.pager a { padding:4px 12px; border:1px solid var(--line); border-radius:6px; background:var(--surface); text-decoration:none; }
.shot { display:block; width:100%; margin-top:14px; border-radius:14px; border:1px solid var(--line); background:var(--surface); box-shadow:0 8px 24px rgb(17 21 25 / .10); }
.shot.failed { aspect-ratio:360 / 800; display:grid; place-items:center; text-align:center; color:var(--miss); padding:16px; }
#stage h2 { font-size:20px; line-height:1.3; letter-spacing:-.01em; }
#stage p { color:var(--dim); margin-top:4px; }
#stage .note { color:var(--warn); }
.changed { display:inline-block; margin-left:6px; padding:1px 6px; border-radius:4px; background:var(--warn); color:#fff; font-size:11px; font-weight:700; }
.change { margin:10px 0; padding:10px 12px; border:1px solid var(--warn); border-radius:8px; background:var(--surface); overflow-wrap:anywhere; }
.change ul { margin:6px 0 0; padding-left:18px; }
.change .why, .change .commits { margin:4px 0 0; font-size:12px; color:var(--dim); }
.older > summary { cursor:pointer; font-size:12px; color:var(--dim); margin-top:6px; }
.change del { color:var(--miss); } .change ins { color:var(--hit); text-decoration:none; }

.panel { display:grid; gap:16px; }
.panel > * { background:var(--surface); border-radius:12px; padding:18px 20px; min-width:0; }
.panel h3 { font-size:16px; margin-bottom:12px; }
.panel h3 .dim { font-size:13px; }
.panel h4 { font-size:13px; margin:18px 0 8px; }
.events li { padding:10px 0; border-top:1px solid var(--line); overflow-wrap:anywhere; }
.events li:first-child { border-top:0; padding-top:0; }
.events dl, #dev dl { display:grid; grid-template-columns:max-content minmax(0, 1fr); gap:2px 14px; margin-top:6px; font-size:13px; overflow-wrap:anywhere; }
dt { color:var(--dim); }
.mx { font-size:14px; line-height:1.5; color:var(--ink); }
.mx h3 { display:flex; align-items:center; gap:8px; margin:22px 0 10px; font-size:15px; font-weight:800; }
.mx h3:first-child { margin-top:0; }
.mx h4 { display:flex; align-items:center; gap:8px; margin:16px 0 2px; font-size:13px; font-weight:700; }
.mx .count { padding:1px 8px; border-radius:10px; background:var(--paper); color:var(--dim); font-size:12px; font-weight:700; }
.mpart { border-top:1px solid var(--line); }
.mpart > summary { display:flex; align-items:center; gap:8px; padding:12px 0; cursor:pointer; list-style:none; }
.mpart > summary::-webkit-details-marker { display:none; }
.mpart > summary::before { content:'▸'; width:14px; color:var(--dim); font-size:14px; }
.mpart[open] > summary::before { content:'▾'; }
.mpart > summary h3 { margin:0; }
.mpart > summary:hover h3 { color:var(--pick); }
.mpart[open] { padding-bottom:12px; }
.tcs { margin:8px 0 0; padding:0; list-style:none; }
.tcs > li { margin-bottom:10px; padding:12px 14px; border:1px solid var(--line); border-left:4px solid var(--hit); border-radius:8px; font-size:14px; line-height:1.5; }
.tcs > li.bad { border-left-color:var(--miss); }
.tcs .top { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; margin-bottom:8px; }
.tcs .top strong { flex:1 1 160px; font-size:15px; }
.tcs .no { color:var(--dim); font-size:12px; font-weight:700; font-variant-numeric:tabular-nums; }
.chip.bad { background:#FDE4E5; color:#A3141E; }
.tcs .show { padding:3px 10px; border:1px solid var(--pick); border-radius:6px; background:var(--surface); color:var(--pick); font:inherit; font-size:12px; font-weight:700; cursor:pointer; }
.tcs .show:hover { background:var(--pick); color:#fff; }
.tcs .noshot { color:var(--dim); font-size:12px; }
.tcs dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:4px 12px; margin:0; }
.tcs dt { color:var(--dim); font-size:12px; line-height:21px; }
.tcs dd { margin:0; overflow-wrap:anywhere; }
.tcs dd.expect { font-weight:600; }
.tcs .check { margin:8px 0 0; padding:6px 10px; border-radius:6px; background:#FFEFD2; color:#7A4E00; font-size:13px; }
.tcs .at { margin:8px 0 0; color:var(--dim); font-size:12px; overflow-wrap:anywhere; }
.msum .caseinfo { margin:4px 0 12px; font-size:14px; line-height:1.55; }
.msum .caseinfo .when { font-weight:600; }
.msum .caseinfo .note { margin-top:6px; color:var(--dim); font-size:13px; }
.msum .caseinfo .change { margin-top:10px; }
.msum .strip .cap .changed { margin-left:6px; }
.msum .devinfo dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 14px; font-size:13px; overflow-wrap:anywhere; }
.msum .devinfo dt { color:var(--dim); }
.btools .bexport { margin-left:16px; color:var(--dim); font-size:13px; }
.btools .bexport button { margin-left:6px; }
#matrix { width:min(960px, 94vw); max-height:90vh; padding:0 16px 16px; border:0; border-radius:10px; overflow:auto; background:var(--surface); color:var(--ink); box-shadow:0 16px 48px rgb(17 21 25 / .35); }
#matrix::backdrop { background:rgb(17 21 25 / .55); }
#matrix .bar { position:sticky; top:0; display:flex; align-items:center; justify-content:space-between; gap:16px; padding:12px 0; background:var(--surface); }
#matrix .close { width:32px; height:32px; border:0; border-radius:6px; background:none; font-size:18px; cursor:pointer; }
.mlinks { font-size:14px; }
.mlinks h4 { margin:12px 0 4px; font-size:14px; }
.mlinks dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 16px; margin:0; }
.mlinks dt { color:var(--dim); font-weight:600; }
.mlinks dd { margin:0; }
#metrics > h3 { margin:20px 0 10px; font-size:15px; }
.mpage { margin-bottom:12px; padding:10px 14px; border-radius:10px; background:var(--paper); }
.mpage > p { font-weight:700; }
.mpage > p .dim { font-size:12px; }
.flags { margin:8px 0 0; }
.flag { display:inline-block; margin:0 6px 4px 0; padding:2px 8px; border-radius:4px; background:#FFEFD2; color:#7A4E00; font-size:12px; font-weight:700; }
.mclick + p, .mpart > p.dim { margin:4px 0 8px; font-size:13px; }
.mx .none, .mx .mnone { color:var(--dim); font-weight:400; }
.chip { display:inline-block; padding:2px 8px; border-radius:4px; font-size:12px; font-weight:700; white-space:nowrap; vertical-align:2px; }
.chip.view { background:#E3ECFF; color:#1747C9; } .chip.click { background:#DDF2E3; color:#17603F; } .chip.etc { background:#FFEFD2; color:#7A4E00; }
.mlist > li { margin-bottom:8px; padding:12px 14px; border:1px solid var(--line); border-radius:10px; overflow-wrap:anywhere; }
.mlist .mname { margin-left:8px; font-size:16px; font-weight:700; }
.mlist .mname.none { font-size:14px; font-weight:400; }
.mlist .mgroup { margin-left:8px; color:var(--dim); font-size:13px; }
.kv { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 10px; align-items:start; margin-top:10px; }
.kv li { display:contents; }
.kv .k { justify-self:start; padding:2px 8px; border-radius:4px; font-size:12px; font-weight:700; line-height:18px; white-space:nowrap; }
.kv .k.screenname { background:#E3ECFF; color:#1747C9; }
.kv .k.eventnamegroup { background:#EDE4FA; color:#5B2A9D; }
.kv .k.eventname { background:#DDF2E3; color:#17603F; }
.kv .k.hit { background:#FFE7D6; color:#9A3D00; }
.kv .k.param { background:var(--paper); color:#33404C; }
.kv .v { font-weight:600; line-height:22px; overflow-wrap:anywhere; }
/* a value carried over from the page's VIEW: same colour, outlined instead of filled */
.kv li.from .k { background:none; box-shadow:inset 0 0 0 1px currentColor; }
.kv li.from .k::before { content:'↳ '; }
.kv li.from .v { color:var(--dim); font-weight:400; }
.mpage .kv .k.param { background:var(--surface); }
.mclick { width:100%; border-collapse:collapse; }
.mclick th, .mclick td { padding:9px 12px 9px 0; border-top:1px solid var(--line); text-align:left; vertical-align:top; overflow-wrap:anywhere; }
.mclick thead th { border-top:0; padding-bottom:4px; color:var(--dim); font-size:12px; font-weight:600; }
.mclick tbody th { width:38%; font-weight:600; }
.mclick td:last-child { width:26%; padding-right:0; color:#33404C; }
.mclick .kv { margin-top:0; font-size:13px; }
.mclick thead th.eventnamegroup { color:#5B2A9D; } .mclick thead th.eventname { color:#17603F; }
.names { width:100%; border-collapse:collapse; font-size:14px; }
.names th, .names td { text-align:left; padding:7px 10px 7px 0; border-top:1px solid var(--line); vertical-align:top; font-weight:400; }
.names thead th { color:var(--dim); border-top:0; }
.names tbody th { font-weight:700; overflow-wrap:anywhere; }
.state.hit, td.hit { color:var(--hit); } .state.miss, td.miss { color:var(--miss); font-weight:700; } .state.warn, td.warn { color:var(--warn); } .state.unknown, td.unknown { color:var(--dim); }
.state.hit::before, td.hit::before { content:"● "; } .state.miss::before, td.miss::before { content:"○ "; } .state.warn::before, td.warn::before { content:"◐ "; }
details > summary { cursor:pointer; padding:9px 0; font-weight:700; }
#policy details, .policy details { border-top:1px solid var(--line); }
.prose { overflow-x:auto; overflow-wrap:anywhere; margin-bottom:10px; }
.prose p { max-width:76ch; margin:0 0 8px; }
.prose p:empty { display:none; }
.prose ul, .prose ol { margin:0 0 8px; padding-left:20px; }
.prose ul { list-style:disc; } .prose ol { list-style:decimal; }
.prose li p { margin:0; }
.prose table { border-collapse:collapse; margin:4px 0 12px; font-size:13px; min-width:100%; }
.prose th, .prose td { border:1px solid var(--line); padding:6px 9px; text-align:left; vertical-align:top; min-width:72px; }
.prose th { background:var(--paper); font-weight:700; }
.prose td p, .prose th p { margin:0; max-width:none; }
.prose code { background:var(--paper); padding:0 4px; border-radius:3px; font-size:13px; }
#policy details h4, .policy details h4 { margin-top:6px; }
#policy details > a, .policy details > a { display:inline-block; margin-bottom:14px; color:var(--pick); }
.plain li { padding:7px 0; border-top:1px solid var(--line); overflow-wrap:anywhere; }
.plain + .plain { margin-top:14px; }
.runbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; padding-top:12px; font-size:13px; color:var(--dim); }
.runbar:has(#label:empty):has(#onlywrap[hidden]):has(#remote[hidden]) { display:none; }
.runbar strong { color:var(--ink); }
.runbar #remote { display:contents; }
.runbar form { display:flex; gap:6px; }
.runbar input[type=text], .runbar #branch, .runbar select, .runbar button { padding:5px 10px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; }
.runbar #branch { width:220px; }
.runbar button { cursor:pointer; }
.runbar #remote[hidden] { display:none; }
.export { margin:0 0 14px; color:var(--dim); font-size:13px; }
.export button { margin-left:6px; padding:5px 10px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; cursor:pointer; }
.export button:hover { border-color:var(--pick); color:var(--pick); }
.timeline li { padding:9px 0; border-top:1px solid var(--line); overflow-wrap:anywhere; }
.timeline .year { padding:14px 0 4px; border:0; font-weight:700; }
.timeline .when { float:right; color:var(--dim); font-variant-numeric:tabular-nums; }
.timeline .tag { margin-left:6px; }
.timeline details > summary { padding:4px 0 0; font-weight:400; color:var(--dim); }
.timeline details li { padding:4px 0; border:0; font-size:13px; }
.timeline + .plain { margin-top:14px; }
#dev summary, .compare summary { padding:0; }
#dev dl { margin-top:12px; }

.compare { background:var(--surface); border-radius:12px; padding:18px 20px; margin-bottom:64px; }
.compare table { width:100%; border-collapse:collapse; margin-top:12px; }
.compare th, .compare td { text-align:left; padding:10px 12px 10px 0; border-top:1px solid var(--line); vertical-align:top; }
.compare thead th { color:var(--dim); font-size:13px; font-weight:600; border-top:0; }
.compare p { font-size:13px; color:var(--dim); margin-top:12px; max-width:90ch; }

@media (max-width:1080px) {
	.work { grid-template-columns:200px minmax(0, 1fr); }
	.panel { grid-column:1 / -1; }
	#stage { position:static; max-width:372px; }
}
@media (max-width:680px) {
	.wrap { padding:0 16px; }
	.top .wrap { height:auto; padding-top:10px; padding-bottom:10px; flex-wrap:wrap; gap:8px; }
	.find { flex-basis:100%; }
	#rail { grid-auto-flow:row; grid-template-columns:1fr 1fr; grid-auto-columns:auto; gap:8px; }
	#rail li + li::before { display:none; }
	.work { grid-template-columns:minmax(0, 1fr); }
	#cases { position:static; max-height:none; }
	#cases ul { display:flex; gap:4px; overflow-x:auto; }
	#cases li { flex:0 0 150px; }
}
#views { display:flex; gap:4px; }
#views a { padding:6px 12px; border-radius:6px; text-decoration:none; font-weight:700; color:var(--dim); white-space:nowrap; }
#views a[aria-current=page] { background:var(--ink); color:var(--surface); }
#views[hidden], #funnels[hidden], #mapview[hidden], #detail[hidden], #home[hidden] { display:none; }
h1 a { color:inherit; text-decoration:none; }
#home { padding-top:40px; padding-bottom:64px; }
#home h2 { font-size:22px; margin-bottom:20px; }
.doors { display:grid; grid-template-columns:1fr 1fr; gap:20px; }
.doors a { display:flex; flex-direction:column; gap:10px; min-height:340px; padding:28px; border:2px solid var(--line); border-radius:14px; background:var(--surface); color:var(--ink); text-decoration:none; overflow:hidden; }
.doors a:hover, .doors a:focus-visible { border-color:var(--pick); }
.doors strong { font-size:32px; font-weight:800; }
.doors a:hover strong { color:var(--pick); }
.doors p { color:var(--dim); max-width:38ch; }
.doors ul { display:flex; gap:20px; list-style:none; color:var(--dim); font-size:13px; }
.doors b { font-size:20px; color:var(--ink); font-variant-numeric:tabular-nums; }
#h-shots { display:flex; gap:12px; margin-top:auto; height:150px; }
#h-shots img { width:96px; align-self:flex-start; border:1px solid var(--line); border-radius:8px; }
@media (max-width:680px) { .doors { grid-template-columns:1fr; } .doors a { min-height:0; } }
#mstats { padding:16px 0 10px; font-size:13px; color:var(--dim); }
.mbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; }
#mpaths { display:flex; flex-wrap:wrap; gap:6px; flex:1; }
#mpaths a { padding:5px 10px; border:1px solid var(--line); border-radius:6px; background:var(--surface); text-decoration:none; font-weight:700; }
#mq { width:300px; max-width:100%; padding:6px 10px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; }
.legend { padding:10px 0; font-size:13px; }
.mapgrid { display:grid; grid-template-columns:minmax(0,1fr) 380px; gap:16px; align-items:start; }
#cols { display:flex; gap:1px; overflow-x:auto; background:var(--line); border:1px solid var(--line); border-radius:8px; height:calc(100vh - 230px); min-height:420px; }
.col { position:relative; flex:0 0 280px; overflow-y:auto; background:var(--surface); }
.col h3 { position:sticky; top:0; z-index:1; padding:10px 12px; font-size:13px; background:var(--surface); border-bottom:1px solid var(--line); overflow-wrap:anywhere; }
.col li a { display:block; padding:8px 12px; text-decoration:none; border-bottom:1px solid var(--paper); }
.col li a:hover { background:var(--paper); }
.col li a[aria-current] { background:var(--pick); color:#fff; }
.col li a[aria-current] .dim, .col li a[aria-current] .svc { color:#fff; }
.col .svc { display:inline-block; min-width:30px; margin-right:6px; font-size:12px; font-weight:700; color:var(--dim); }
.col .route { font-weight:700; overflow-wrap:anywhere; }
.col .meta { display:block; font-size:12px; }
.col .changed { margin-left:6px; }
.col details { border-top:1px solid var(--line); }
.col summary { padding:8px 12px; cursor:pointer; font-size:13px; font-weight:700; }
.col .note { padding:6px 12px 10px; font-size:12px; }
.col .ext li, .col .un li { padding:8px 12px; border-bottom:1px solid var(--paper); font-size:13px; overflow-wrap:anywhere; }
.col code, .msum code { font-size:12px; overflow-wrap:anywhere; }
#msum { position:sticky; top:76px; max-height:calc(100vh - 92px); overflow-y:auto; padding:16px; background:var(--surface); border:1px solid var(--line); border-radius:8px; }
.msum h3 { font-size:16px; overflow-wrap:anywhere; }
.msum h4 { margin:16px 0 6px; font-size:13px; }
.msum .sec { margin-top:14px; border-top:1px solid var(--line); }
.msum .sec > summary { padding:12px 0 8px; font-size:14px; font-weight:700; cursor:pointer; }
.msum .strip { display:flex; gap:12px; margin:12px 0 4px; padding-bottom:16px; overflow-x:auto; overscroll-behavior-x:contain; }
.msum .strip { cursor:grab; user-select:none; }
.msum .strip:active { cursor:grabbing; }
.msum .strip .item { position:relative; flex:0 0 220px; }
.msum .strip .zoom { position:absolute; top:8px; right:8px; width:32px; height:32px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font-size:16px; line-height:1; cursor:pointer; box-shadow:0 2px 6px rgb(17 21 25 / .15); }
.msum .strip .zoom:hover { border-color:var(--pick); color:var(--pick); }
.msum .cover { cursor:zoom-in; }
#zoom { padding:0; border:0; border-radius:10px; max-width:96vw; max-height:96vh; overflow:auto; background:var(--surface); color:var(--ink); box-shadow:0 16px 48px rgb(17 21 25 / .35); }
#zoom::backdrop { background:rgb(17 21 25 / .55); }
#zoom .bar { position:sticky; top:0; display:flex; align-items:center; justify-content:space-between; gap:16px; padding:8px 8px 8px 16px; background:var(--surface); border-bottom:1px solid var(--line); font-size:14px; }
#zoom .close { width:32px; height:32px; border:0; border-radius:6px; background:none; font-size:18px; cursor:pointer; }
#zoom .close:hover { background:var(--paper); }
#zoom img { display:block; height:calc(96vh - 50px); cursor:zoom-in; }
#zoom.big img { height:auto; width:min(720px, 94vw); cursor:zoom-out; }
.msum .strip .state { width:100%; padding:0; border:0; background:none; font:inherit; color:inherit; text-align:left; cursor:pointer; }
.msum .strip img, .msum .strip .failed { display:block; width:100%; border:1px solid var(--line); border-radius:8px; background:var(--surface); }
.msum .strip .failed { padding:40px 12px; color:var(--miss); text-align:center; }
.msum .strip .cap { display:block; margin-top:6px; font-size:12px; line-height:1.35; color:var(--dim); }
.msum .strip .state[aria-pressed=true] img { outline:3px solid var(--pick); outline-offset:-3px; }
.msum .strip .state[aria-pressed=true] .cap { color:var(--ink); font-weight:700; }
.msum .same { margin-top:14px; }
.msum .same.policy h3 { font-size:15px; margin:22px 0 10px; }
.msum .same.policy h3 .dim { font-size:12px; font-weight:400; }
.msum .cover { display:block; width:min(100%, 240px); margin:12px 0; border:1px solid var(--line); border-radius:6px; }
.msum .nocap { margin:12px 0; padding:10px 12px; background:var(--paper); border-radius:6px; font-size:13px; }
.msum .open { display:inline-block; padding:7px 12px; border-radius:6px; background:var(--pick); color:#fff; text-decoration:none; font-weight:700; }
.msum .matrix { width:100%; border-collapse:collapse; font-size:13px; }
.msum .matrix th, .msum .matrix td { padding:5px 6px; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; }
.msum .api li, .msum .moves li { padding:4px 0; font-size:13px; overflow-wrap:anywhere; }
#mgaps { margin:16px 0 0; }
#mparts { margin:8px 0 40px; }
#mparts li, #mgaps li { padding:3px 0; overflow-wrap:anywhere; }
.tolist { padding-bottom:10px; font-size:13px; }
.tolist a { color:var(--pick); font-weight:700; }
#boardview[hidden], #bsum[hidden] { display:none; }
.btools { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; padding:10px 24px; font-size:13px; color:var(--dim); }
.btools button, .btools a { padding:5px 10px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; cursor:pointer; text-decoration:none; }
.btools button:hover, .btools a:hover { border-color:var(--pick); color:var(--pick); }
#board[data-part=map] .rest, #board[data-part=rest] .main { display:none; }
#board { position:relative; overflow:hidden; height:calc(100vh - 210px); min-height:420px; border-top:1px solid var(--line); background:#E4E8EC; cursor:grab; touch-action:none; user-select:none; }
#board:active { cursor:grabbing; }
#plane { position:absolute; left:0; top:0; transform-origin:0 0; }
#plane svg { position:absolute; left:0; top:0; width:1px; height:1px; overflow:visible; pointer-events:none; }
#plane path { fill:none; stroke:#9AA6B2; stroke-width:2; }
.region { position:absolute; border-radius:28px; pointer-events:none; }
.region.l1.t0 { background:#DCE8FF; } .region.l1.t1 { background:#DDF2E3; } .region.l1.t2 { background:#FFEFD2; } .region.l1.t3 { background:#E9E4F3; }
.region.l2 { background:rgba(255,255,255,.6); }
.rname { position:absolute; left:32px; top:28px; font-weight:800; color:var(--ink); white-space:nowrap; line-height:1.15; }
.rname small { font-weight:600; color:var(--dim); font-size:.6em; }
.l1 > .rname { left:60px; top:44px; font-size:clamp(72px, calc(22px / var(--k, 1)), 190px); }
.l2 > .rname { font-size:clamp(34px, calc(15px / var(--k, 1)), 70px); }
#board[data-zoom=far] .l2 { z-index:1; background:rgba(255,255,255,.72); }
#board[data-zoom=far] .l2 { pointer-events:auto; cursor:zoom-in; }
#board[data-zoom=far] .l2:hover { background:rgba(255,255,255,.9); }
#board[data-zoom=far] .l2 > .rname { inset:0; display:flex; align-items:center; justify-content:center; padding:0 24px; text-align:center; white-space:normal; word-break:keep-all; font-size:calc(13px / var(--k, 1)); }
.depth { position:absolute; top:-64px; width:180px; font-size:18px; font-weight:800; color:var(--dim); white-space:nowrap; }
.node { position:absolute; display:flex; flex-direction:column; color:var(--ink); text-decoration:none; }
.node .name { flex:0 0 48px; display:flex; align-items:flex-end; padding-bottom:8px; min-width:0; font-size:14px; font-weight:600; }
.node .name > span:first-child { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.node .name .changed { flex:none; }
.node img { width:100%; height:400px; object-fit:cover; object-position:top; border:1px solid var(--line); border-radius:10px; background:var(--surface); }
.node .empty { height:24px; padding:0 8px; border:1px dashed #9AA6B2; border-radius:6px; background:var(--surface); color:var(--dim); font-size:12px; line-height:22px; }
.node .skip { height:auto; border-style:solid; line-height:1.4; padding:6px 8px; white-space:normal; }
.node[aria-current=true] img, .node[aria-current=true] .empty { outline:5px solid var(--pick); outline-offset:2px; }
#bsum { position:absolute; top:12px; right:12px; bottom:12px; width:var(--bw); overflow-y:auto; padding:16px; background:var(--surface); border:1px solid var(--line); border-radius:8px; cursor:auto; user-select:text; box-shadow:0 8px 24px rgb(17 21 25 / .12); }
#board { --bw:clamp(360px, var(--bwant, 35%), calc(100% - 24px)); }
#bgrip { position:absolute; top:12px; bottom:12px; right:calc(12px + var(--bw) - 6px); width:12px; cursor:col-resize; touch-action:none; }
#bgrip::after { content:''; position:absolute; top:50%; left:4px; width:4px; height:48px; margin-top:-24px; border-radius:2px; background:var(--line); }
#bgrip:hover::after, #bgrip:focus-visible::after, #bgrip.on::after { background:var(--pick); }
#bsum[hidden] + #bgrip { display:none; }
#bsum .close { float:right; width:32px; height:32px; margin:-4px -4px 0 8px; border-radius:6px; color:var(--ink); font-size:18px; line-height:32px; text-align:center; text-decoration:none; }
#bsum .back { float:left; width:32px; height:32px; margin:-4px 8px 0 -4px; border-radius:6px; color:var(--ink); font-size:18px; line-height:32px; text-align:center; text-decoration:none; }
#bsum .close:hover, #bsum .back:hover { background:var(--paper); }
@media (max-width:900px) {
	.mapgrid { grid-template-columns:1fr; }
	#cols { height:60vh; }
	.col { flex-basis:240px; }
	#msum { position:static; max-height:none; }
}
</style>
<header class="top"><div class="wrap">
	<h1><a href="#map">원소스</a></h1>
	<nav id="views" aria-label="보기"><a id="v-map" href="#map">지도</a><a id="v-rest" href="#rest" hidden>모아 보기</a></nav>
	<form class="find" onsubmit="return false">
		<input id="q" type="search" autocomplete="off" aria-label="화면, 얼럿 문구, 지표 이름, 정책 절, 사내 용어로 찾기" placeholder="찾기: 차량번호 불일치, 플신인, OP20-31816, 희망가">
		<div id="found" hidden><p id="qnote"></p><ol id="results"></ol></div>
	</form>
</div></header>
<div class="wrap runbar">
	<strong id="label"></strong>
	<span id="remote" hidden>
		<label>캡처한 브랜치 <select id="runs"></select></label>
		<button id="again" type="button">이 브랜치 다시 캡처</button>
		<form id="runform"><input id="branch" list="branches" autocomplete="off" required aria-label="캡처할 브랜치 이름" placeholder="다른 브랜치 이름"> <button>캡처</button><datalist id="branches"></datalist></form>
		<span id="runstate" role="status"></span>
	</span>
</div>
<div id="boardview" hidden>
	<div class="btools">
		<button id="b-out" type="button" aria-label="축소">−</button><button id="b-in" type="button" aria-label="확대">+</button>
		<button id="b-fit" type="button">전체 보기</button>
		<span class="bexport"><button id="csv-cases" type="button" hidden>케이스 (CSV)</button><button id="csv-metrics" type="button" hidden>지표 (CSV)</button><button id="b-matrix" type="button">자료 대조</button></span>
	</div>
	<div id="board" aria-label="화면 판">
		<div id="plane"><svg id="wires" aria-hidden="true"></svg><div id="nodes"></div></div>
		<aside id="bsum" class="msum" aria-label="고른 화면 요약" hidden></aside>
		<div id="bgrip" role="separator" aria-orientation="vertical" aria-label="패널 너비 조절" title="끌어서 너비 조절 · 두 번 누르면 처음 너비로" tabindex="0"></div>
	</div>
</div>
<div class="wrap" id="mapview" hidden>
	<p id="mstats"></p>
	<p class="tolist"><a href="#map">큰 판으로 보기</a></p>
	<div class="mbar">
		<span class="dim">저장한 경로</span><nav id="mpaths" aria-label="저장한 경로"></nav>
		<input id="mq" type="search" autocomplete="off" aria-label="경로, screenname, 파일 이름으로 화면 찾기" placeholder="화면 찾기: /apply/owner, 비교견적신청">
	</div>
	<p class="dim legend">● 스크린샷 있음 (케이스 수) · ○ 아직 캡처하지 않음 · ↗ 지도에 없는 다른 서비스. 화면을 누르면 그 화면에서 갈 수 있는 화면이 오른쪽에 펼쳐집니다. 이동은 FE 코드에서 읽은 것만 보여 줍니다. 저장한 경로는 코드의 이동 순서대로 적었고, 지도가 읽지 못한 이동은 사람이 코드에서 확인한 위치를 함께 보여 줍니다.</p>
	<div class="mapgrid">
		<div id="cols" aria-label="화면 지도"></div>
		<aside id="msum" class="msum" aria-label="고른 화면 요약"></aside>
	</div>
	<details id="mgaps" class="compare"></details>
	<details id="mparts" class="compare"></details>
</div>
<dialog id="matrix" class="compare" aria-label="자료 대조">
	<form method="dialog" class="bar"><strong>자료 대조: screenname이 FE, MPM, UFM에 모두 있는가</strong><button class="close" aria-label="닫기" title="닫기">✕</button></form>
		<table>
			<thead><tr><th scope="col">screenname</th><th scope="col">FE 소스</th><th scope="col">MPM 매핑표</th><th scope="col">UFM 피그마</th></tr></thead>
			<tbody>${matrixRows}</tbody>
		</table>
		<p>화면은 로컬에서 띄운 실제 앱을 케이스별로 손으로 쓴 응답을 넣어 캡처한 것입니다. MPM은 ${esc(mpm.fetchedAt)}에 Confluence에서 읽어 온 원문(${mpmBody.pages.length}개 편, ${mpmBody.sections.length}개 절)이고, UFM은 ${esc(ufm.fetchedAt)}에 읽어 둔 사본입니다. FE는 빌드할 때의 작업 폴더 소스입니다.</p>
</dialog>
<script>
${search.toString()}
(${app.toString()})(${JSON.stringify(view).replace(/</g, '\\u003c')}, ${JSON.stringify(funnels).replace(/</g, '\\u003c')}, ${JSON.stringify(docs).replace(/</g, '\\u003c')}, ${JSON.stringify(glossary).replace(/</g, '\\u003c')}, search, ${JSON.stringify(summary)}, ${JSON.stringify(LABEL)}, ${JSON.stringify(mapView).replace(/</g, '\\u003c')});
</script>
</html>`;

await writeFile(`${OUT}/index.html`, html);
// --single: one self-contained file for sharing (screenshots inlined), opens with a double-click and needs no folder
if (process.argv.includes('--single')) {
	const shots = [...new Set(html.match(/shots\/[^"\\]+\.png/g))];
	const inlined = Object.fromEntries(await Promise.all(shots.map(async (p) => [p, `data:image/png;base64,${(await readFile(`${OUT}/${p}`)).toString('base64')}`])));
	await writeFile(`${OUT}/one-source.html`, html.replace(/shots\/[^"\\]+\.png/g, (p) => inlined[p]));
	console.log(`dist/one-source.html: ${shots.length} screenshots inlined`);
}
console.log(`dist/index.html: ${screens.length} screens, ${screens.reduce((n, s) => n + s.cases.length, 0)} cases`);
