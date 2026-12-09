// The guard must send every non-local request a dev server makes to the mock server, and leave local ones alone.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./ssr-guard.cjs', import.meta.url));
const child = `
const https = require('https'), http = require('http');
const viaRequest = (mod, ...a) => new Promise((ok, fail) => mod.get(...a, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => ok(b)); }).on('error', fail));
(async () => {
	const out = [];
	out.push(await viaRequest(https, 'https://apidev.encar.com/v1/a?x=1'));
	out.push(await viaRequest(https, { hostname: 'api.encar.io', path: '/v1/b', headers: { accept: 'application/json' } }));
	out.push(await viaRequest(http, 'http://example.com/v1/c'));
	out.push(await (await fetch('https://apidev.encar.com/v1/d', { method: 'POST', body: '{}' })).text());
	out.push(await (await fetch(process.env.LOCAL + '/local')).text());
	console.log(JSON.stringify(out));
})();
`;

test('ssr guard: outside requests go to the mock server, local ones do not', async () => {
	const seen = [];
	const mock = createServer((req, res) => { seen.push(`${req.method} ${req.url} ${req.headers['x-one-source-host']}`); res.end('mock'); });
	const local = createServer((req, res) => res.end('local'));
	await new Promise((r) => mock.listen(0, '127.0.0.1', r));
	await new Promise((r) => local.listen(0, '127.0.0.1', r));
	try {
		const env = { ...process.env, NODE_OPTIONS: `--import=${new URL('./ssr-guard.cjs', import.meta.url)}`, ONE_SOURCE_SSR_MOCK: `http://127.0.0.1:${mock.address().port}`, LOCAL: `http://127.0.0.1:${local.address().port}` };
		// async exec: the servers above live in this process and must keep answering
		const { execFile } = await import('node:child_process');
		const out = await new Promise((ok, fail) => execFile(process.execPath, ['-e', child], { env, timeout: 20000 }, (e, so, se) => (e ? fail(new Error(se || e.message)) : ok(so))));
		assert.deepEqual(JSON.parse(out), ['mock', 'mock', 'mock', 'mock', 'local']);
		assert.deepEqual(seen, ['GET /v1/a?x=1 apidev.encar.com', 'GET /v1/b api.encar.io', 'GET /v1/c example.com', 'POST /v1/d apidev.encar.com']);
	} finally { mock.close(); local.close(); }
});
