// Captures one branch of the monorepo into runs/<slug>/ and builds its catalog, compared against runs/master.
// usage: node src/branch.mjs <branch> [--all]
// A branch that was captured before is brought up to date: only the screens that the commits since then can change are
// captured again (src/deps.mjs). --all captures every screen.
// Steps are printed as "STEP <text>" lines so the server (src/server.mjs) can show progress.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startApp, up, waitUp } from './apps.mjs';
import { affected } from './deps.mjs';

const run = promisify(execFile);
// ponytail: fixed ports (each service's own port + 100), so one branch run at a time (the server queues them)
const OFFSET = 100;

// Branch names become folder names. Anything outside this set is replaced, so a name can never climb out of its parent folder.
export const slug = (branch) => branch.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');

export async function remoteBranches(monorepo) {
	const { stdout } = await run('git', ['-C', monorepo, 'ls-remote', '--heads', 'origin'], { maxBuffer: 1 << 26 });
	return stdout.split('\n').filter(Boolean).map((l) => l.split('\trefs/heads/')[1]);
}

const step = (text) => console.log(`STEP ${text}`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const branch = process.argv[2];
	const config = JSON.parse(await readFile('config.json', 'utf8'));
	// only names the remote really has: this is the gate that keeps arbitrary text out of the git commands below
	if (!branch || !(await remoteBranches(config.monorepo)).includes(branch)) throw new Error(`origin에 없는 브랜치입니다: ${branch}`);

	const out = resolve('runs', slug(branch));
	// outside this repo: Next treats the nearest lockfile above the app as the workspace root, and ours would win
	const tree = resolve('..', 'one-source-work', slug(branch));
	await mkdir(out, { recursive: true });

	step('브랜치 내려받는 중');
	await run('git', ['-C', config.monorepo, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
	const sha = (await run('git', ['-C', config.monorepo, 'rev-parse', `refs/remotes/origin/${branch}`])).stdout.trim();
	if (existsSync(tree)) await run('git', ['-C', tree, 'checkout', '--detach', '--force', sha]);
	else await run('git', ['-C', config.monorepo, 'worktree', 'add', '--detach', tree, sha]);

	const defs = {};
	const screens = [];
	for (const file of (await readdir('screens')).filter((f) => f.endsWith('.json'))) {
		const text = await readFile(`screens/${file}`, 'utf8');
		const { service, source, cases } = JSON.parse(text);
		defs[file] = createHash('sha1').update(text).digest('hex');
		screens.push({ file, service, source, cases: cases.map((c) => c.id) });
	}
	// null: every screen. Otherwise the screens whose code or definition changed since this branch was last captured.
	let only = null;
	const why = new Map(); // screen file -> what makes it need a new capture
	const last = await readFile(`${out}/meta.json`, 'utf8').then(JSON.parse, () => null);
	const captured = await readFile(`${out}/capture.json`, 'utf8').then(JSON.parse, () => null);
	const known = last?.sha && captured && (await run('git', ['-C', config.monorepo, 'cat-file', '-e', `${last.sha}^{commit}`]).then(() => true, () => false));
	if (known && !process.argv.includes('--all')) {
		step('바뀐 화면 찾는 중');
		let changed = (await run('git', ['-C', config.monorepo, 'diff', '--name-only', '--no-renames', last.sha, sha], { maxBuffer: 1 << 26 })).stdout.split('\n').filter(Boolean);
		// capture-skip.json: changes a person checked and found invisible in the captures. Tied to that exact file content
		// (blob), so the next change to the same file is traced again.
		for (const { file, blob, why } of await readFile('capture-skip.json', 'utf8').then(JSON.parse, () => [])) {
			const now = await run('git', ['-C', config.monorepo, 'rev-parse', `${sha}:${file}`]).then((r) => r.stdout.trim(), () => null);
			if (now === blob && changed.includes(file)) (changed = changed.filter((f) => f !== file)), console.log(`  제외: ${file} (${why})`);
		}
		const before = (file) => run('git', ['-C', config.monorepo, 'show', `${last.sha}:${file}`], { maxBuffer: 1 << 26 }).then((r) => r.stdout, () => null);
		for (const [file, by] of await affected(changed, screens, tree, config, before)) why.set(file, by);
		const have = new Set(captured.map((r) => `${r.file} ${r.caseId}`));
		// runs made before definitions were recorded: a case with no capture yet is the only sign of an edited definition
		for (const s of screens) if (!why.has(s.file) && (last.defs ? last.defs[s.file] !== defs[s.file] : s.cases.some((id) => !have.has(`${s.file} ${id}`)))) why.set(s.file, '화면 정의가 바뀜');
		only = [...why.keys()];
		console.log(`${last.sha.slice(0, 7)}..${sha.slice(0, 7)}: 바뀐 파일 ${changed.length}개 -> 다시 찍을 화면 ${only.length}/${screens.length}개`);
		for (const [file, by] of why) console.log(`  ${file} <- ${by}`);
	}
	const todo = screens.filter((s) => !only || only.includes(s.file));

	// The capture about to be replaced is kept: history/<id>/ holds the previous shots and data of every screen this run
	// captures again, and entry.json says why and which commits. The catalog shows these as each screen's change history.
	// A run that stops before the end is retried with the same id, and the copy made by the first try is kept: the
	// screens it already re-captured would otherwise be saved as their own "before".
	// ponytail: a retry after new commits gets a new id and saves those half-updated screens; --all after such a stop is the clean way out
	const entryDir = captured && last?.sha && todo.length ? `${out}/history/${last.capturedAt.slice(0, 10)}_${last.sha.slice(0, 7)}..${sha.slice(0, 7)}` : null;
	// a retry keeps what the first try copied and adds only the screens it did not have
	const kept = entryDir ? await readFile(`${entryDir}/entry.json`, 'utf8').then(JSON.parse, () => null) : null;
	const fresh = todo.filter((s) => !kept?.screens[s.file]);
	if (entryDir && fresh.length) {
		step('이전 화면 보관 중');
		const files = new Set(fresh.map((s) => s.file));
		for (const s of fresh) {
			const shots = `shots/${s.file.replace('.json', '')}`;
			if (existsSync(`${out}/${shots}`)) await cp(`${out}/${shots}`, `${entryDir}/${shots}`, { recursive: true });
		}
		const rows = kept ? JSON.parse(await readFile(`${entryDir}/capture.json`, 'utf8')) : [];
		await writeFile(`${entryDir}/capture.json`, JSON.stringify([...rows, ...captured.filter((r) => files.has(r.file))]));
		const log = async (file) => (await run('git', ['-C', config.monorepo, 'log', '--no-merges', '--date=short', '--format=%h%x1f%ad%x1f%s', `${last.sha}..${sha}`, '--', file], { maxBuffer: 1 << 26 }).then((r) => r.stdout, () => ''))
			.split('\n').filter(Boolean).slice(0, 5).map((l) => { const [hash, date, subject] = l.split('\x1f'); return { hash, date, subject }; });
		const entry = kept || { from: last.sha, fromAt: last.capturedAt, to: sha, at: new Date().toISOString(), screens: {} };
		for (const s of fresh) {
			const by = why.get(s.file) || '전체 캡처';
			const file = by.replace(/ \(.*\)$/, '');
			entry.screens[s.file] = { why: by, commits: file.includes('/') ? await log(file) : [] };
		}
		await writeFile(`${entryDir}/entry.json`, JSON.stringify(entry, null, '\t'));
	}
	console.log(`TOTAL ${todo.reduce((n, s) => n + s.cases.length, 0)}`);

	// nothing to capture: no server is started, so nothing has to be installed or built
	if (todo.length) {
		step('패키지 설치 중');
		await run('yarn', ['install', '--immutable'], { cwd: tree, maxBuffer: 1 << 26 });

		step('공용 패키지 빌드 중');
		// the services import @encarpkg/* from each package's dist/, which is not in git
		await run('yarn', ['packages@build'], { cwd: tree, maxBuffer: 1 << 26 });
	}

	step('화면 서버 켜는 중');
	// only the services that have screens to capture
	const used = new Set(todo.map((s) => s.service));
	const apps = [];
	const urls = {};
	const stop = () => apps.forEach((a) => a.stop());
	process.on('exit', stop);
	for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));
	try {
		for (const name of used) {
			const service = config.services[name];
			if (!service?.dev) throw new Error(`config.json에 ${name}의 dev 명령이 없습니다.`);
			const port = +new URL(service.baseUrl).port + OFFSET;
			const url = `http://localhost:${port}`;
			if (await up(url)) throw new Error(`${port} 포트를 다른 프로세스가 쓰고 있습니다.`);
			const app = startApp(service, tree, port);
			apps.push(app);
			await waitUp(url, app);
			urls[`ONE_SOURCE_BASE_URL_${name.toUpperCase()}`] = url;
		}

		const env = { ...process.env, ONE_SOURCE_OUT: out, ...urls, ONE_SOURCE_MONOREPO: tree, ...(branch !== 'master' && { ONE_SOURCE_BASELINE: resolve('runs', 'master') }), ONE_SOURCE_LABEL: branch, ...(only && { ONE_SOURCE_ONLY: JSON.stringify(only) }) };
		step(only ? `바뀐 화면 ${only.length}개 캡처 중` : '캡처 중');
		if (todo.length) await new Promise((done, fail) => spawn('node', ['src/capture.mjs'], { env, stdio: 'inherit' }).on('exit', (code) => (code ? fail(new Error('캡처가 실패했습니다.')) : done())));
		stop();
		// only now does the kept copy describe a finished update
		if (entryDir) {
			const entry = JSON.parse(await readFile(`${entryDir}/entry.json`, 'utf8'));
			// listed: the screens this run captured again (a stopped first try may have copied more)
			const screens = Object.fromEntries(todo.map((s) => [s.file, entry.screens[s.file]]));
			await writeFile(`${entryDir}/entry.json`, JSON.stringify({ ...entry, screens, to: sha, at: new Date().toISOString(), done: true }, null, '\t'));
		}

		step('지도 만드는 중');
		// the map is extra: if it fails the catalog is still built, without the map view
		await new Promise((done) => spawn('node', ['src/map.mjs'], { env, stdio: 'inherit' }).on('exit', done));

		// Policy text (MPM) and code history (commits, Jira titles) come from outside the code, so they are fetched again on
		// every run. Read-only GET requests to Atlassian; needs CONFLUENCE_EMAIL and CONFLUENCE_TOKEN where the server runs.
		// A failure keeps the copy from the last run and is reported, it does not stop the catalog.
		const refresh = async (label, script) => {
			step(label);
			const code = await new Promise((done) => spawn('node', [script], { env, stdio: 'inherit' }).on('exit', done));
			if (code) console.error(`${label} 실패: 지난번 자료를 그대로 씁니다.`);
		};
		await refresh('정책 문서(MPM) 받는 중', 'src/mpm.mjs');
		await refresh('히스토리 만드는 중', 'src/history.mjs');

		step('카탈로그 만드는 중');
		await writeFile(`${out}/meta.json`, JSON.stringify({ branch, sha, capturedAt: new Date().toISOString(), defs, ...(only && { updated: { from: last.sha, screens: only } }) }));
		await new Promise((done, fail) => spawn('node', ['src/build.mjs'], { env, stdio: 'inherit' }).on('exit', (code) => (code ? fail(new Error('카탈로그 생성이 실패했습니다.')) : done())));
		step('완료');
	} finally {
		stop();
	}
}
