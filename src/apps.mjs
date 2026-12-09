// Starts the dev servers of the services in config.json, each behind the server-side guard (src/ssr-guard.cjs), so a
// page's own server cannot call a real API while it is being captured.
// usage: node src/apps.mjs [service …]     (default: every service that has a "dev" command; Ctrl+C stops them)
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SSR_PORT = +process.env.ONE_SOURCE_SSR_PORT || 4199;
export const up = (url) => fetch(url, { redirect: 'manual' }).then(() => true, () => false);

// Returns stop(). The app runs in its own process group, so the whole yarn -> env-cmd -> next/vite chain stops at once.
export function startApp(service, cwd, port, ssrPort = SSR_PORT) {
	const guard = fileURLToPath(new URL('./ssr-guard.cjs', import.meta.url));
	// --import, not --require: yarn adds its own --require for PnP, and next dev merges two --require values into one broken path
	const env = { ...process.env, ONE_SOURCE_SSR_MOCK: `http://127.0.0.1:${ssrPort}`, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${pathToFileURL(guard)}`.trim() };
	const child = spawn('yarn', [...service.dev, '--port', String(port)], { cwd, env, detached: true, stdio: 'ignore' });
	return { child, stop: () => { try { process.kill(-child.pid); } catch {} } };
}

export async function waitUp(url, app, tries = 150) {
	for (let i = 0; !(await up(url)); i++) {
		if (i > tries || app.child.exitCode != null) throw new Error(`화면 서버가 켜지지 않았습니다: ${url}`);
		await new Promise((r) => setTimeout(r, 2000));
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const config = JSON.parse(await readFile('config.json', 'utf8'));
	const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(config.services).filter((n) => config.services[n].dev);
	const apps = [];
	const stopAll = () => apps.forEach((a) => a.stop());
	process.on('exit', stopAll);
	for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
	for (const name of names) {
		const service = config.services[name];
		if (!service?.dev) throw new Error(`config.json에 ${name}의 dev 명령이 없습니다.`);
		// the same two variables src/capture.mjs and src/build.mjs read, so another checkout (the master worktree) can be served on its own ports
		const baseUrl = process.env[`ONE_SOURCE_BASE_URL_${name.toUpperCase()}`] || service.baseUrl;
		if (await up(baseUrl)) { console.log(`${name}: ${baseUrl} 는 이미 켜져 있습니다. 그 서버에는 서버 쪽 차단이 걸려 있지 않을 수 있습니다.`); continue; }
		const app = startApp(service, process.env.ONE_SOURCE_MONOREPO || config.monorepo, new URL(baseUrl).port);
		apps.push(app);
		await waitUp(baseUrl, app);
		console.log(`${name}: ${baseUrl}`);
	}
	console.log('켜 두었습니다. 다른 터미널에서 npm run capture 를 실행하세요. Ctrl+C로 끕니다.');
	await new Promise(() => {});
}
