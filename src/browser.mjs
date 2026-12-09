// Shared page setup: nothing leaves the machine except static assets.
// API calls are answered from mocks, enlog calls are recorded by a stub, everything else is aborted.
import { createServer } from 'node:http';
import { chromium, devices } from 'playwright-core';

const STATIC = new Set(['stylesheet', 'image', 'font', 'media']);
const CORS = (req) => ({
	'access-control-allow-origin': req.headers().origin || '*',
	'access-control-allow-credentials': 'true',
	'access-control-allow-headers': req.headers()['access-control-request-headers'] || '*',
	'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
});

// "GET /estimate/*/registration-possibility" -> matcher on method + pathname suffix.
// "GET /search/car/list/mobile?q=AdType.A" also needs each listed query value to appear inside the request's value,
// for apps that call one path several times with different queries. Keys with a query are tried first.
// "IMAGE /carpicture/*" answers an image request with a labelled placeholder: { "label": "차량 사진" }.
export function compileMocks(mocks = {}) {
	return Object.entries(mocks)
		.map(([key, res]) => {
			const [method, target] = key.split(' ');
			const [glob, query = ''] = target.split('?');
			const re = new RegExp(`${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')}$`);
			return { method, re, res, query: [...new URLSearchParams(query)] };
		})
		.sort((a, b) => (b.query.length > 0) - (a.query.length > 0));
}

export function findMock(compiled, method, pathname, search = '') {
	const asked = new URLSearchParams(search);
	return compiled.find((m) => m.method === method && m.re.test(pathname) && m.query.every(([k, v]) => asked.get(k)?.includes(v)))?.res;
}

const placeholder = ({ label = '', width = 720, height = 480 }) =>
	`<svg xmlns="http://www.w3.org/2000/svg" width="${+width}" height="${+height}"><rect width="100%" height="100%" fill="#dfe5ec"/><text x="50%" y="50%" font-size="40" fill="#556" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif">${String(label).replace(/[<&]/g, '')}</text></svg>`;

// Answers the API calls an app's own server makes (getServerSideProps), which the browser never sees. The dev server
// is started behind src/ssr-guard.cjs and sends them here. Same mocks, same log; entries are marked "(서버)".
export async function startServerMock(port) {
	let now = { compiled: [], log: { api: [], unmocked: [] } };
	const server = createServer((req, res) => {
		const { pathname, search } = new URL(req.url, 'http://x');
		const key = `${req.method} ${pathname} (서버)`;
		const mock = findMock(now.compiled, req.method, pathname, search);
		(mock ? now.log.api : now.log.unmocked).push(key);
		req.resume();
		res.writeHead(mock ? (mock.status ?? 200) : 502, { 'content-type': 'application/json' }).end(JSON.stringify(mock?.body ?? {}));
	});
	await new Promise((ok, fail) => server.once('error', (e) => fail(new Error(e.code === 'EADDRINUSE' ? `${port} 포트를 이미 쓰고 있습니다. 다른 캡처가 돌고 있는지 확인하세요.` : e.message))).listen(port, '127.0.0.1', ok));
	return { use: (compiled, log) => (now = { compiled, log }), close: () => server.close() };
}

export async function launch() {
	return chromium.launch({ channel: 'chrome' });
}

// Returns { page, log } where log collects what the page tried to do.
export async function openPage(browser, baseUrl, mocks, serverMock, cookies = {}, storage = {}) {
	const compiled = compileMocks(mocks);
	const log = { api: [], unmocked: [] };
	serverMock?.use(compiled, log);
	const context = await browser.newContext({ ...devices['iPhone 13'], viewport: { width: 360, height: 800 }, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
	await context.addInitScript(() => {
		// Pages that shuffle with Math.random (car 내차고의 판매사례) would differ on every capture and trip change detection,
		// so every page gets the same sequence (mulberry32, fixed seed). Server-side rendering is not covered.
		let seed = 20261204;
		Math.random = () => {
			let t = (seed += 0x6d2b79f5);
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		// The real enlog script is external and blocked; this stub records what the page would have logged.
		window.__enlog = [];
		window.enlog = {
			sendJson: (data) => window.__enlog.push(data),
			dataTalk: { setHit() {}, setViewParam() {} },
			// fem 차량 상세 calls update() and destroy() on it when the page scrolls
			ScrollObserver: class { update() {} destroy() {} },
		};
		// Dev-server overlays (React Query devtools, Next indicator) are not part of the product screen.
		document.addEventListener('DOMContentLoaded', () => {
			const style = document.createElement('style');
			style.textContent = '.tsqd-parent-container, nextjs-portal { display: none !important; }';
			document.head.append(style);
		});
	});
	// login and similar state the apps read from cookies; set for the app's own address, which is where both the page and its server look
	await context.addCookies(Object.entries(cookies).map(([name, value]) => ({ name, value: String(value), url: baseUrl })));
	// state an earlier step of a flow leaves in sessionStorage/localStorage, for screens that cannot be reached by clicking through
	// (the step in between is an outside site). Only where nothing is stored yet, so the page's own writes survive a reload.
	await context.addInitScript((s) => {
		for (const [kind, store] of [['session', sessionStorage], ['local', localStorage]])
			for (const [k, v] of Object.entries(s[kind] || {})) if (store.getItem(k) === null) store.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
	}, storage);
	const page = await context.newPage();
	const appHost = new URL(baseUrl).host;

	await page.route('**/*', async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const type = req.resourceType();
		if (url.host === appHost || url.protocol === 'data:') return route.continue();

		// Web fonts are CORS-checked and the font host does not allow the localhost origin, so the app would
		// silently fall back to system fonts. Fetch the real file and hand it over with the header the page needs.
		if (type === 'font') {
			const res = await route.fetch().catch(() => null);
			return res ? route.fulfill({ response: res, headers: { ...res.headers(), ...CORS(req) } }) : route.abort();
		}
		// A page from another host is an ad iframe or a jump to another service (payment, identity check, the live site).
		// None of those are static assets, so they get an empty page instead of a real request.
		if (type === 'document') return route.fulfill({ status: 200, contentType: 'text/html', body: '' });
		// app code builds photo addresses on the image host, so a data: URL in the mock cannot stand in for them
		const picture = type !== 'document' && findMock(compiled, 'IMAGE', url.pathname, url.search);
		if (picture) return route.fulfill({ status: 200, headers: { ...CORS(req), 'content-type': 'image/svg+xml' }, body: placeholder(picture) });
		if (STATIC.has(type)) return route.continue();

		const isApi = url.host.endsWith('encar.com') || url.host.endsWith('encar.io');
		const called = type === 'xhr' || type === 'fetch';
		// An API on another host (the loan service) is answered only when a mock names its path; without one it is
		// dropped quietly like any third-party call, so analytics hosts do not show up as missing mocks.
		if (!isApi && !called) return route.abort();
		if (req.method() === 'OPTIONS') return isApi || findMock(compiled, req.headers()['access-control-request-method'], url.pathname, url.search) ? route.fulfill({ status: 204, headers: CORS(req) }) : route.abort();

		const key = `${req.method()} ${url.pathname}`;
		const mock = findMock(compiled, req.method(), url.pathname, url.search);
		if (!mock) {
			if (isApi && called) log.unmocked.push(key);
			return route.abort();
		}
		log.api.push(key);
		return route.fulfill({
			status: mock.status ?? 200,
			headers: { ...CORS(req), 'content-type': 'application/json' },
			body: JSON.stringify(mock.body ?? {}),
		});
	});
	// remock: answers that change partway through a case (the {"mock": {...}} step); newer entries win
	return { page, context, log, remock: (extra) => compiled.unshift(...compileMocks(extra)) && compiled.sort((a, b) => (b.query.length > 0) - (a.query.length > 0)) };
}
