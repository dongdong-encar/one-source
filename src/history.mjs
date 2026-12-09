// Writes data/history.json: for every screen, the commits that touched its code, plus the Jira title of every ticket
// those commits (and the MPM text) name. Read-only: git log and GET requests only.
// Needs CONFLUENCE_EMAIL and CONFLUENCE_TOKEN in the environment (the same Atlassian account reads Jira).
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY = /[A-Z][A-Z0-9]+-\d+/g;
// ponytail: a file reached from more than SHARED pages is common code (Header, useApply) and is left out, otherwise every
// screen would list every refactor. Raise it, or pick files per screen by hand, if a screen's history looks thin.
const SHARED = 5;

const isFile = (p) => existsSync(p) && statSync(p).isFile();
export const resolveImport = (spec, from, src) => {
	const base = spec.startsWith('app/') ? join(src, spec.slice(4)) : spec.startsWith('.') ? join(dirname(from), spec) : null;
	return base && [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'), `${base}.js`, `${base}.jsx`, join(base, 'index.js'), join(base, 'index.jsx')].find(isFile);
};

// A file that only passes other files' exports along (an index file): { names: { Name: [spec, nameThere] }, stars, always }.
// null for any file with code of its own. Lazy exports (`export const X = lazyload(() => import('./X'))`) are allowed and
// not listed: they are other screens.
export function barrelOf(code) {
	const names = {};
	const stars = [];
	const always = [];
	const rest = code
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, list, spec) => {
			for (const x of list.split(',')) { const [a, b] = x.trim().split(/\s+as\s+/); if (a) names[b || a] = [spec, a]; }
			return '';
		})
		.replace(/export\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, spec) => (stars.push(spec), ''))
		.replace(/export\s+const\s+[\w$]+\s*=\s*[\w$.]+\(\s*\(\)\s*=>\s*import\(\s*['"][^'"]+['"]\s*\)\s*\)\s*;?/g, '')
		.replace(/import\s+[^'"]*?from\s*['"]([^'"]+)['"]\s*;?/g, (_, spec) => (always.push(spec), ''));
	return rest.trim() ? null : { names, stars, always };
}

// Every file a page reaches through imports inside the service's own src.
// A named import from an index file follows only those names, so importing one page from `pages/x/index` does not
// pull in every other page that index re-exports.
// staticOnly: do not follow import('…'). In a react-router app those are the lazily loaded pages, i.e. other screens.
export async function closure(entry, src, seen = new Set(), staticOnly = false) {
	if (seen.has(entry)) return seen;
	seen.add(entry);
	if (!/\.[jt]sx?$/.test(entry)) return seen;
	const code = await readFile(entry, 'utf8');
	const enter = async (file, names, depth = 0) => {
		if (!file) return;
		const barrel = names && depth < 8 && /\.[jt]sx?$/.test(file) ? barrelOf(await readFile(file, 'utf8')) : null;
		if (!barrel) return closure(file, src, seen, staticOnly);
		seen.add(file);
		for (const spec of barrel.always) await enter(resolveImport(spec, file, src), null);
		for (const name of names) {
			const hit = barrel.names[name];
			if (hit) await enter(resolveImport(hit[0], file, src), hit[1] === 'default' ? null : [hit[1]], depth + 1);
			else for (const spec of barrel.stars) await enter(resolveImport(spec, file, src), [name], depth + 1);
		}
	};
	for (const m of code.matchAll(/(?:import|export)\s+([^'"()]*?)\s*from\s*['"]([^'"]+)['"]|import\s*(\()?\s*['"]([^'"]+)['"]/g)) {
		if (m[3] && staticOnly) continue;
		// `{ A, B as C }` alone -> ['A', 'B']; a default or namespace import takes the whole file
		const named = m[1]?.trim().match(/^(?:type\s+)?\{([^}]*)\}$/);
		await enter(resolveImport(m[2] || m[4], entry, src), named ? named[1].split(',').map((x) => x.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean) : null);
	}
	return seen;
}

export const parseLog = (out) =>
	out.split('\x1e').filter((r) => r.trim()).map((r) => {
		const [head, ...files] = r.trim().split('\n').filter(Boolean);
		const [hash, date, subject] = head.split('\x1f');
		return { hash, date, subject, keys: [...new Set(subject.match(KEY) || [])], files };
	});

async function walk(dir) {
	const out = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.isDirectory()) out.push(...(await walk(join(dir, e.name))));
		else if (/\.tsx$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(join(dir, e.name));
	}
	return out;
}

async function jira(key) {
	const { CONFLUENCE_EMAIL: email, CONFLUENCE_TOKEN: token } = process.env;
	const res = await fetch(`https://encar.atlassian.net/rest/api/3/issue/${key}?fields=summary,status,issuetype,created,resolutiondate`, {
		headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` },
	});
	if (res.status === 404 || res.status === 403) return null; // deleted, or a project this account cannot read
	if (!res.ok) throw new Error(`GET issue ${key} -> ${res.status}`);
	const { fields: f } = await res.json();
	return { summary: f.summary, status: f.status?.name, type: f.issuetype?.name, created: f.created?.slice(0, 10), resolved: f.resolutiondate?.slice(0, 10) || null };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (!process.env.CONFLUENCE_EMAIL || !process.env.CONFLUENCE_TOKEN) throw new Error('CONFLUENCE_EMAIL and CONFLUENCE_TOKEN must be set');
	const config = JSON.parse(await readFile('config.json', 'utf8'));
	const screens = {};
	const keys = new Set(JSON.stringify(JSON.parse(await readFile('data/mpm-body.json', 'utf8')).sections).match(/OP20-\d+/g) || []);
	const reach = {}; // service -> file -> number of pages that reach it
	for (const name of (await readdir('screens')).filter((f) => f.endsWith('.json'))) {
		const screen = JSON.parse(await readFile(`screens/${name}`, 'utf8'));
		const src = join(config.monorepo, config.services[screen.service].src);
		if (!reach[screen.service]) {
			const count = (reach[screen.service] = {});
			for (const page of await walk(join(src, 'pages'))) for (const f of await closure(page, src)) count[f] = (count[f] || 0) + 1;
		}
		const page = join(config.monorepo, screen.source);
		const files = [...(await closure(page, src))].filter((f) => f === page || reach[screen.service][f] <= SHARED).map((f) => relative(config.monorepo, f));
		const out = execFileSync('git', ['-C', config.monorepo, 'log', '--no-merges', '--date=short', '--format=%x1e%h%x1f%ad%x1f%s', '--name-only', '--', ...files], { encoding: 'utf8', maxBuffer: 1 << 28 });
		const commits = parseLog(out);
		for (const c of commits) for (const k of c.keys) keys.add(k);
		screens[name.replace(/\.json$/, '')] = { files, commits };
		console.log(`${name}: ${files.length} files, ${commits.length} commits`);
	}
	const issues = {};
	const list = [...keys];
	for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(async (k) => (issues[k] = await jira(k))));
	const branch = execFileSync('git', ['-C', config.monorepo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
	await writeFile('data/history.json', JSON.stringify({ fetchedAt: new Date().toISOString().slice(0, 10), branch, screens, issues }, null, '\t'));
	console.log(`history: ${list.length} tickets, ${Object.values(issues).filter(Boolean).length} with a Jira title`);
}
