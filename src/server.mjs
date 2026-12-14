// Serves the per-branch catalogs under /runs/<slug>/ and runs "capture this branch" requests one at a time.
// usage: node src/server.mjs [port]
// There is no login, so it listens on this machine only. To let colleagues on the office network open it:
//   ONE_SOURCE_HOST=0.0.0.0 node src/server.mjs      (never on a network you do not trust)
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { remoteBranches, slug } from './branch.mjs';

const PORT = +process.argv[2] || 4100;
const HOST = process.env.ONE_SOURCE_HOST || '127.0.0.1';
// A page on another site can point its own domain at this machine (DNS rebinding) and then read everything here as "same origin".
// Such a request carries that domain in Host, so only this machine's own names and plain IP addresses are answered.
const ownHost = (h = '') => { const n = h.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase(); return n === 'localhost' || isIP(n) > 0 || [hostname().toLowerCase(), `${hostname().toLowerCase()}.local`].includes(n); };
const SAFE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' };
const RUNS = resolve('runs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
const config = JSON.parse(await readFile('config.json', 'utf8'));
const total = (await Promise.all((await readdir('screens')).filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await readFile(`screens/${f}`, 'utf8')).cases.length))).reduce((a, b) => a + b, 0);

let branches = { at: 0, list: [] };
async function branchList() {
	// ponytail: refreshed at most once a minute; a branch pushed seconds ago needs a retry
	if (Date.now() - branches.at > 60_000) branches = { at: Date.now(), list: await remoteBranches(config.monorepo) };
	return branches.list;
}

const queue = [];
let current = null; // { branch, step, done, total }
const failed = {}; // branch -> message of the last failed run
function next() {
	if (current || !queue.length) return;
	const job = (current = { branch: queue.shift(), step: '대기 중', done: 0, total });
	const { branch } = job;
	delete failed[branch];
	const child = spawn('node', ['src/branch.mjs', branch], { stdio: ['ignore', 'pipe', 'pipe'] });
	let err = '';
	child.stdout.on('data', (buf) => {
		for (const line of String(buf).split('\n')) {
			if (line.startsWith('STEP ')) job.step = line.slice(5);
			if (line.startsWith('TOTAL ')) job.total = +line.slice(6);
			if (/^(ok|FAIL)\s/.test(line)) job.done++;
		}
	});
	child.stderr.on('data', (buf) => (err = (err + buf).slice(-2000)));
	// "close" (not "exit"): output can still arrive after the process is gone. A null code means it was killed.
	child.on('close', (code) => {
		if (code !== 0) failed[branch] = err.trim().split('\n').findLast((l) => l.includes('Error'))?.replace(/^.*Error: /, '') || '실패했습니다.';
		current = null;
		next();
	});
}

async function runs() {
	const out = [];
	for (const dir of existsSync(RUNS) ? await readdir(RUNS) : []) {
		const meta = await readFile(`${RUNS}/${dir}/meta.json`, 'utf8').then(JSON.parse, () => null);
		if (meta && existsSync(`${RUNS}/${dir}/index.html`)) out.push({ ...meta, href: `/runs/${dir}/` });
	}
	return out.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
}

const send = (res, status, body, type = TYPES['.json']) => res.writeHead(status, { ...SAFE, 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));

createServer(async (req, res) => {
	try {
		if (!ownHost(req.headers.host)) return send(res, 421, { error: '이 주소로는 열 수 없습니다.' });
		const url = new URL(req.url, 'http://x');
		if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, { current, queue, failed, runs: await runs() });
		if (req.method === 'GET' && url.pathname === '/api/branches') {
			const q = (url.searchParams.get('q') || '').toLowerCase();
			return send(res, 200, (await branchList()).filter((b) => b.toLowerCase().includes(q)).slice(0, 30));
		}
		if (req.method === 'POST' && url.pathname === '/api/run') {
			// only this page may start a run: a form or script on another site cannot send this header pair
			if (req.headers.origin && URL.parse(req.headers.origin)?.host !== req.headers.host) return send(res, 403, { error: '다른 사이트에서는 시작할 수 없습니다.' });
			if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON으로 보내 주세요.' });
			let body = '';
			for await (const chunk of req) if ((body += chunk).length > 1000) return send(res, 413, { error: '요청이 너무 큽니다.' });
			const { branch } = JSON.parse(body);
			if (typeof branch !== 'string' || !(await branchList()).includes(branch)) return send(res, 400, { error: 'origin에 없는 브랜치입니다.' });
			// every branch is compared against master, so master is captured first when it has never been
			if (branch !== 'master' && !existsSync(`${RUNS}/master/index.html`) && current?.branch !== 'master' && !queue.includes('master')) queue.push('master');
			if (current?.branch !== branch && !queue.includes(branch)) queue.push(branch);
			next();
			return send(res, 202, { queued: branch, href: `/runs/${slug(branch)}/` });
		}
		if (req.method === 'GET' && url.pathname === '/') {
			const latest = (await runs())[0];
			return latest ? res.writeHead(302, { location: latest.href }).end() : send(res, 200, START, TYPES['.html']);
		}
		if (req.method === 'GET' && url.pathname.startsWith('/runs/')) {
			let file = resolve(RUNS, '.' + decodeURIComponent(url.pathname.slice(5)));
			if (file !== RUNS && !file.startsWith(RUNS + sep)) return send(res, 403, { error: '허용되지 않는 경로입니다.' });
			if (existsSync(file) && statSync(file).isDirectory()) {
				if (!url.pathname.endsWith('/')) return res.writeHead(302, { location: url.pathname + '/' }).end();
				file += '/index.html';
			}
			if (!existsSync(file)) return send(res, 404, START, TYPES['.html']);
			res.writeHead(200, { ...SAFE, 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
			return createReadStream(file).pipe(res);
		}
		send(res, 404, { error: '없는 주소입니다.' });
	} catch (e) {
		// the message can carry file paths, so it stays in the terminal
		console.error(e);
		send(res, 500, { error: '서버에서 오류가 났습니다.' });
	}
}).listen(PORT, HOST, () => console.log(`one-source: http://localhost:${PORT}${HOST === '127.0.0.1' ? ' (이 PC에서만 열립니다)' : ` (${HOST}로 열어 둠: 같은 네트워크의 누구나 볼 수 있습니다)`}`));

// Shown before any branch has been captured, and for a branch whose first capture is still running.
const START = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>원소스</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 16px;color:#111519;background:#EEF1F4}input,button{font:inherit;padding:8px 10px;border:1px solid #D5DBE1;border-radius:6px}button{background:#1747C9;color:#fff;border-color:#1747C9;cursor:pointer}p{color:#5A6672}</style>
<h1>원소스</h1><p id="s">불러오는 중</p>
<form id="f"><input id="b" list="l" placeholder="브랜치 이름" autocomplete="off" required size="36"> <button>이 브랜치 캡처</button><datalist id="l"></datalist></form>
<script>
const $ = (id) => document.getElementById(id);
$('b').oninput = async () => $('l').replaceChildren(...(await (await fetch('/api/branches?q=' + encodeURIComponent($('b').value))).json()).map((n) => new Option(n)));
$('f').onsubmit = async (e) => { e.preventDefault(); const r = await fetch('/api/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ branch: $('b').value }) }); if (!r.ok) $('s').textContent = (await r.json()).error; tick(); };
async function tick() {
	const s = await (await fetch('/api/state')).json();
	const here = s.runs.find((r) => r.href === location.pathname);
	if (here) return location.reload();
	$('s').textContent = s.current ? s.current.branch + ' · ' + s.current.step + (s.current.done ? ' ' + s.current.done + '/' + s.current.total : '') + (s.queue.length ? ' · 대기 ' + s.queue.length + '건' : '') : Object.keys(s.failed).length ? '실패: ' + Object.entries(s.failed).map(([b, m]) => b + ' (' + m + ')').join(', ') : s.runs.length ? '' : '아직 캡처한 브랜치가 없습니다. master부터 캡처해 보세요.';
	if (!s.current && s.runs.length && location.pathname === '/') location.href = s.runs[0].href;
}
tick(); setInterval(tick, 3000);
</script></html>`;
