// Captures every case of every screen file into dist/shots and writes dist/capture.json.
// usage: node src/capture.mjs [screenFileSubstring]
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { SSR_PORT } from './apps.mjs';
import { launch, openPage, startServerMock } from './browser.mjs';

const config = JSON.parse(await readFile('config.json', 'utf8'));
// a branch run (src/branch.mjs) points these at its own output folder and dev server
const OUT = process.env.ONE_SOURCE_OUT || 'dist';
const filter = process.argv[2] || '';
// a branch run that re-captures only the changed screens names them here (a JSON list of file names)
const only = process.env.ONE_SOURCE_ONLY ? JSON.parse(process.env.ONE_SOURCE_ONLY) : null;
const files = (await readdir('screens')).filter((f) => f.endsWith('.json') && (only ? only.includes(f) : f.includes(filter))).sort();

const STEP = {
	fill: (page, [selector, value]) => page.fill(selector, value),
	click: (page, selector) => page.click(selector),
	select: (page, [selector, value]) => page.selectOption(selector, value),
	wait: (page, ms) => page.waitForTimeout(ms),
	press: (page, key) => page.keyboard.press(key),
	back: (page) => page.goBack(),
	// with "clock": "paused" the page's timers only move when a step says so
	tick: (page, ms) => page.clock.runFor(ms),
	scroll: (page, selector) => page.locator(selector).first().evaluate((el) => el.scrollIntoView({ block: 'center' })),
};

const browser = await launch();
const serverMock = await startServerMock(SSR_PORT);
// a filtered run keeps the other screens' previous results
let all = await readFile(`${OUT}/capture.json`, 'utf8').then(JSON.parse, () => []);
for (const file of files) {
	const screen = JSON.parse(await readFile(`screens/${file}`, 'utf8'));
	// a branch run sets ONE_SOURCE_BASE_URL_SELL etc. to the servers it started
	const baseUrl = process.env[`ONE_SOURCE_BASE_URL_${screen.service.toUpperCase()}`] || config.services[screen.service].baseUrl;
	const dir = `${OUT}/shots/${file.replace('.json', '')}`;
	await mkdir(dir, { recursive: true });
	const result = [];

	for (const c of screen.cases) {
		const { page, context, log, remock } = await openPage(browser, baseUrl, { ...screen.mocks, ...c.mocks }, serverMock, { ...screen.cookies, ...c.cookies }, { session: { ...screen.session, ...c.session }, local: { ...screen.local, ...c.local } });
		const query = new URLSearchParams({ ...screen.query, ...c.query });
		let error = null;
		let enlog = { events: [], clickTargets: [] };
		let text = '';
		let fonts = [];
		try {
			// "now" pins the browser clock (calendars); "entry" opens another route first when the screen only works after in-app navigation
			// "clock": "paused" also stops timers (countdowns, auto-advancing banners, timed redirects), which a fixed time alone does not
			if ((c.clock ?? screen.clock) === 'paused') {
				const at = new Date(c.now || screen.now || '2026-12-01T10:00:00+09:00');
				await page.clock.install({ time: at });
				await page.clock.pauseAt(at);
			} else if (c.now || screen.now) await page.clock.setFixedTime(new Date(c.now || screen.now));
			// "alert": "show" draws the browser's own alert() on the page, since a real one never appears in a screenshot.
			// Like the real one it stops the code that called it (by throwing), so the screen stays as it was when the alert came up.
			// ponytail: alert() only; confirm()/prompt() return a value the page branches on, add when a screen needs them
			// a real confirm() is dismissed (answers no) by the browser driver; "confirm": "accept" answers yes so the step after it can be reached
			if ((c.confirm ?? screen.confirm) === 'accept') await page.addInitScript(() => (window.confirm = () => true));
			if ((c.alert ?? screen.alert) === 'show') {
				let alerted = false;
				await page.exposeFunction('__oneSourceAlerted', () => (alerted = true));
				await page.route('**/*', (route) => (alerted && route.request().isNavigationRequest() ? route.abort('aborted') : route.fallback()));
				await page.addInitScript(() => {
					window.alert = (message) => {
						// the throw below can land in the page's own catch, which then alerts a failure that never happened; only the first one is real
						if (window.__alerted) throw new Error('one-source: stopped at alert()');
						window.__alerted = true;
						// a catch around the alert often leaves the screen (error page, window.close, reload); a real alert would still be up
						history.pushState = history.replaceState = history.back = history.go = window.close = () => {};
						window.__oneSourceAlerted?.();
						const box = document.createElement('div');
						box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font:15px/1.5 sans-serif';
						const card = box.appendChild(document.createElement('div'));
						card.style.cssText = 'background:#fff;color:#111;border-radius:12px;padding:20px;width:280px;white-space:pre-wrap;box-shadow:0 8px 30px rgba(0,0,0,.3)';
						const label = card.appendChild(document.createElement('div'));
						label.style.cssText = 'font-size:12px;color:#667;margin-bottom:8px';
						label.textContent = '브라우저 기본 얼럿';
						card.appendChild(document.createElement('div')).textContent = String(message);
						(document.body || document.documentElement).append(box);
						throw new Error('one-source: stopped at alert()');
					};
				});
			}
			const path = c.entry || screen.entry || screen.route;
			await page.goto(`${baseUrl}${path}${path.includes('?') ? '&' : '?'}${query}`, { waitUntil: 'load', timeout: 60_000 });
			await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
			for (const step of c.steps || []) {
				const [name, arg] = Object.entries(step)[0];
				await (name === 'mock' ? remock(arg) : STEP[name](page, arg));
			}
			// ponytail: fixed settle time for animations/enlog flush; switch to per-case waitFor selector if flaky
			await page.waitForTimeout(1200);
			// not animations: 'disabled' — that freezes fade-ins at their first frame and the text never shows (tried 2026-12-03)
			// stylesheets and web fonts must be in before the shot: the fonts are font-display: swap, so an early shot shows the system font.
			// The wait is timed here, not in the page, because a paused page clock would never fire a page timer.
			fonts = await Promise.race([
				page.evaluate(async () => {
					await Promise.all([...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.sheet || new Promise((ok) => ['load', 'error'].forEach((e) => l.addEventListener(e, ok)))));
					await document.fonts.ready;
					return [...new Set([...document.fonts].filter((f) => f.status === 'error').map((f) => `${f.family} ${f.weight}`))];
				}),
				new Promise((ok) => setTimeout(ok, 10_000, ['10초 안에 글꼴·스타일 로딩이 끝나지 않음'])),
			]);
			await page.screenshot({ path: `${dir}/${c.id}.png` });
			// the board shows hundreds of these at 180px wide; the full 1080x2400 shot costs ~10MB of memory each there
			await page.screenshot({ path: `${dir}/${c.id}.thumb.png`, scale: 'css' });
			text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 2000));
			enlog = await page.evaluate(() => ({
				events: window.__enlog.map(({ client, ...event }) => event),
				// click metrics are declared as data-enlog-dt-* attributes and sent by the real enlog script
				clickTargets: [...document.querySelectorAll('*')]
					.map((el) => ({
						text: (el.textContent || '').trim().slice(0, 30),
						...Object.fromEntries([...el.attributes].filter((a) => a.name.startsWith('data-enlog-dt-')).map((a) => [a.name.slice(14), a.value])),
					}))
					.filter((t) => Object.keys(t).length > 1),
			}));
		} catch (e) {
			error = e.message.split('\n')[0];
		}
		result.push({
			file,
			caseId: c.id,
			shot: `shots/${file.replace('.json', '')}/${c.id}.png`,
			finalUrl: page.url().replace(baseUrl, ''),
			error,
			api: [...new Set(log.api)],
			unmocked: [...new Set(log.unmocked)],
			fontsMissing: fonts,
			enlog,
			text,
		});
		console.log(error ? 'FAIL' : 'ok  ', file, c.id, log.unmocked.length ? `unmocked: ${[...new Set(log.unmocked)].join(', ')}` : '', fonts.length ? `글꼴 누락: ${fonts.join(', ')}` : '');
		await context.close();
	}
	// written screen by screen: a run that is stopped halfway leaves every finished screen's shots and data in step
	all = [...all.filter((r) => r.file !== file), ...result];
	await writeFile(`${OUT}/capture.json`, JSON.stringify(all, null, 2));
}
await browser.close();
serverMock.close();
