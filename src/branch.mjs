// Captures one branch of the monorepo into runs/<slug>/ and builds its catalog, compared against runs/master.
// usage: node src/branch.mjs <branch>
// Steps are printed as "STEP <text>" lines so the server (src/server.mjs) can show progress.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startApp, up, waitUp } from './apps.mjs';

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

	step('패키지 설치 중');
	await run('yarn', ['install', '--immutable'], { cwd: tree, maxBuffer: 1 << 26 });

	step('공용 패키지 빌드 중');
	// the services import @encarpkg/* from each package's dist/, which is not in git
	await run('yarn', ['packages@build'], { cwd: tree, maxBuffer: 1 << 26 });

	step('화면 서버 켜는 중');
	// only the services that have screens to capture
	const used = new Set();
	for (const f of await readdir('screens')) if (f.endsWith('.json')) used.add(JSON.parse(await readFile(`screens/${f}`, 'utf8')).service);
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

		const env = { ...process.env, ONE_SOURCE_OUT: out, ...urls, ONE_SOURCE_MONOREPO: tree, ONE_SOURCE_BASELINE: resolve('runs', 'master'), ONE_SOURCE_LABEL: branch };
		step('캡처 중');
		await new Promise((done, fail) => spawn('node', ['src/capture.mjs'], { env, stdio: 'inherit' }).on('exit', (code) => (code ? fail(new Error('캡처가 실패했습니다.')) : done())));
		stop();

		step('지도 만드는 중');
		// the map is extra: if it fails the catalog is still built, without the map view
		await new Promise((done) => spawn('node', ['src/map.mjs'], { env, stdio: 'inherit' }).on('exit', done));

		step('카탈로그 만드는 중');
		await writeFile(`${out}/meta.json`, JSON.stringify({ branch, sha, capturedAt: new Date().toISOString() }));
		await new Promise((done, fail) => spawn('node', ['src/build.mjs'], { env, stdio: 'inherit' }).on('exit', (code) => (code ? fail(new Error('카탈로그 생성이 실패했습니다.')) : done())));
		step('완료');
	} finally {
		stop();
	}
}
