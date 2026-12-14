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
export const list = (text) => text.split(',').map((x) => x.trim().replace(/^type\s+/, '').split(/\s+as\s+/)).filter((x) => x[0]);
// Takes the `export … from` lines out of the code (comments too) and files them: names[Name] = [spec, nameThere], stars = [spec].
function passedOn(code, names, stars) {
	return code
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/export\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, items, spec) => {
			for (const [a, b] of list(items)) names[b || a] = [spec, a];
			return '';
		})
		// a namespace export is the whole file under one name
		.replace(/export\s*\*\s*as\s+([\w$]+)\s+from\s*['"]([^'"]+)['"]\s*;?/g, (_, name, spec) => ((names[name] = [spec, 'default']), ''))
		.replace(/export\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, spec) => (stars.push(spec), ''));
}

export function barrelOf(code) {
	const names = {};
	const stars = [];
	const always = [];
	const bound = {}; // local name -> [spec, name there], for `import A from 'x'; export { A };`
	const imports = [];
	let own = false;
	const rest = passedOn(code, names, stars)
		.replace(/export\s+const\s+[\w$]+\s*=\s*[\w$.]+\(\s*\(\)\s*=>\s*import\(\s*['"][^'"]+['"]\s*\)\s*\)\s*;?/g, '')
		.replace(/import\s+(?:type\s+)?([^'"]*?)\s*from\s*['"]([^'"]+)['"]\s*;?/g, (_, clause, spec) => {
			const imp = { spec, used: false };
			imports.push(imp);
			const braces = clause.match(/\{([^}]*)\}/);
			for (const [a, b] of braces ? list(braces[1]) : []) bound[b || a] = [spec, a, imp];
			const ns = clause.match(/\*\s*as\s+([\w$]+)/);
			if (ns) bound[ns[1]] = [spec, 'default', imp];
			const def = clause.replace(/\{[^}]*\}|\*\s*as\s+[\w$]+/g, '').replace(/,/g, '').trim();
			if (def) bound[def] = [spec, 'default', imp];
			return '';
		})
		.replace(/import\s*['"]([^'"]+)['"]\s*;?/g, (_, spec) => (always.push(spec), ''))
		// a type has no code: declaring one does not make the file more than an index
		.replace(/^export\s+type\s+[\w$]+[^=\n]*=[^\n]*;[ \t]*$/gm, '')
		.replace(/export\s*(?:type\s+)?\{([^}]*)\}\s*;?/g, (_, items) => {
			for (const [a, b] of list(items)) {
				if (!bound[a]) { own = true; continue; }
				names[b || a] = [bound[a][0], bound[a][1]];
				bound[a][2].used = true;
			}
			return '';
		});
	if (own || rest.trim()) return null;
	// an import that is not passed along is kept as a side effect of loading the file
	always.unshift(...imports.filter((i) => !i.used).map((i) => i.spec));
	return { names, stars, always };
}

// The names a file declares and exports itself, or null when that cannot be told from the text
// (`export const { a } = …`): null is treated as "may export anything".
export function exportsOf(code) {
	if (/export\s+(?:const|let|var)\s*[{[]/.test(code)) return null;
	const names = new Set();
	for (const m of code.matchAll(/export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class|type|interface|enum|namespace)\s+([\w$]+)/g)) names.add(m[1]);
	for (const m of code.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) for (const [a, b] of list(m[1])) names.add(b || a);
	return names;
}

// `import * as api from 'x'` used only as `api.name`: the names. null when the namespace itself is handed on
// (`fn(api)`, `api[key]`, `const { a } = api`), i.e. anything in it may be used.
function membersOf(code, ns) {
	if (!ns) return null;
	const bare = code.replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
	const at = `(?<![\\w$.])${ns.replace(/\$/g, '\\$')}`;
	const members = [...bare.matchAll(new RegExp(`${at}\\.([\\w$]+)`, 'g'))].map((m) => m[1]);
	// every mention but the import itself is a member access
	return members.length && bare.match(new RegExp(`${at}(?![\\w$])`, 'g')).length - 1 === members.length ? [...new Set(members)] : null;
}

// What importing from a file pulls in: { names, stars } are the exports it only passes along (followed per imported
// name), `always` the imports its own code needs, `own` the names it declares itself.
export function infoOf(code) {
	const barrel = barrelOf(code);
	const names = {};
	const stars = [];
	const rest = passedOn(code, names, stars);
	const always = [...rest.matchAll(/(?:import|export)\s+([^'"()]*?)\s*from\s*['"]([^'"]+)['"]|import\s*(\()?\s*['"]([^'"]+)['"]/g)].map((m) => {
		// `{ A, B as C }` alone -> ['A', 'B']; a default or namespace import takes the whole file
		const named = m[1]?.trim().match(/^(?:type\s+)?\{([^}]*)\}$/);
		return { spec: m[2] || m[4], dynamic: !!m[3], names: named ? list(named[1]).map((x) => x[0]) : membersOf(rest, m[1]?.trim().match(/^\*\s*as\s+([\w$]+)$/)?.[1]), locals: localsOf(m[1]) };
	});
	// an index file's own imports are the ones it does not pass along
	if (barrel) return { names: barrel.names, stars, always: always.filter((i) => barrel.always.includes(i.spec)), own: new Set() };
	return { names, stars, always, own: exportsOf(rest), needs: needsOf(rest, always) };
}
// the names an import statement's clause binds in the file: `A, { b as c }, * as d` -> ['A', 'c', 'd']
function localsOf(clause) {
	if (clause == null) return null;
	const braces = clause.match(/\{([^}]*)\}/);
	const out = braces ? list(braces[1]).map(([a, b]) => b || a) : [];
	const ns = clause.match(/\*\s*as\s+([\w$]+)/);
	if (ns) out.push(ns[1]);
	const def = clause.replace(/\{[^}]*\}|\*\s*as\s+[\w$]+|,|\btype\b/g, '').trim();
	if (def) out.push(def);
	return out;
}

// For a file with code of its own: which of its imports the given exports need, following the file's own declarations
// (an export uses a constant that uses an import). Statements that belong to no name (side effects) count for every
// export. Lets `import { Button } from '@encarpkg/design'` skip the rest of a big entry file.
function needsOf(code, imports) {
	const chunks = [];
	for (const line of code.split('\n')) {
		if (!line.trim()) continue;
		// a statement starts at the left margin; a closing bracket there still belongs to the one above
		if (!chunks.length || /^[^\s})\]]/.test(line)) chunks.push('');
		chunks[chunks.length - 1] += `${line}\n`;
	}
	const decl = new Map(); // local name -> its code
	const exported = new Map(); // exported name -> local name
	const shared = []; // code that runs whatever is imported
	for (const text of chunks) {
		if (/^import[\s{*'"]/.test(text)) continue;
		const d = text.match(/^(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class|type|interface|enum|namespace)\s+([\w$]+)/);
		const named = text.match(/^export\s+(?:type\s+)?\{([^}]*)\}/);
		if (d) {
			decl.set(d[3], (decl.get(d[3]) || '') + text);
			if (d[1]) exported.set(d[2] ? 'default' : d[3], d[3]);
		} else if (named) for (const [a, b] of list(named[1])) exported.set(b || a, a);
		else if (/^export\s+default\s/.test(text)) {
			const id = text.match(/^export\s+default\s+([\w$]+)\s*;?\s*$/);
			if (id) exported.set('default', id[1]);
			else decl.set(' default', text), exported.set('default', ' default');
		} else shared.push(text);
	}
	const words = (text) => new Set(text.match(/[A-Za-z_$][\w$]*/g));
	const bodies = new Map([...decl].map(([n, t]) => [n, words(t)]));
	const base = words(shared.join('\n'));
	return (asked) => {
		const used = new Set(base);
		const seen = new Set();
		const todo = asked.map((n) => exported.get(n)).filter(Boolean);
		for (const n of todo) {
			if (seen.has(n)) continue;
			seen.add(n);
			used.add(n);
			for (const w of bodies.get(n) || []) if (bodies.has(w)) todo.push(w); else used.add(w);
		}
		return new Set(imports.map((imp, i) => (imp.dynamic || !imp.locals?.length || imp.locals.some((l) => used.has(l)) ? i : -1)).filter((i) => i >= 0));
	};
}

// read once per run: the same shared files are reached from hundreds of pages
const parsed = new Map();
const parse = (file) => parsed.get(file) || parsed.set(file, readFile(file, 'utf8').then(infoOf)).get(file);

// Every file a page reaches through imports inside the service's own src.
// An import of names follows only those names through the files that pass exports along (index files, `export * from`),
// so importing one page or one API from an index does not pull in everything else that index offers.
// staticOnly: do not follow import('…'). In a react-router app those are the lazily loaded pages, i.e. other screens.
// resolve: how an import path becomes a file. src/deps.mjs passes one that also enters the shared packages.
// done: filled with what was asked of each file, see below. src/deps.mjs reads it to tell which exports a screen uses.
export async function closure(entry, src, seen = new Set(), staticOnly = false, resolve = resolveImport, done = new Set()) {
	// `${file}\0${name}`: asked for that name, `${file}\0*`: everything it passes along, `${file}\0`: its own imports
	const once = (key) => !done.has(key) && done.add(key);
	const visit = async (file, names, star = false) => {
		if (!file) return;
		if (!/\.[jt]sx?$/.test(file)) return void seen.add(file);
		const info = await parse(file);
		// reached through `export *` for some names: a file that neither has nor passes on any of them is not what was imported
		if (star && info.own && !info.stars.length && !names.some((n) => info.own.has(n) || info.names[n])) return;
		seen.add(file);
		// the imports these names need (all of them when the whole file is taken), each followed once per file
		const need = names && info.needs ? info.needs(names.filter((n) => !info.names[n])) : null;
		for (const [i, imp] of info.always.entries()) if ((!need || need.has(i)) && !(imp.dynamic && staticOnly) && once(`${file}\0${i}`)) await visit(resolve(imp.spec, file, src), imp.names);
		if (!names) {
			if (!once(`${file}\0*`)) return;
			for (const [spec, name] of Object.values(info.names)) await visit(resolve(spec, file, src), name === 'default' ? null : [name]);
			for (const spec of info.stars) await visit(resolve(spec, file, src), null);
			return;
		}
		for (const name of names) {
			if (!once(`${file}\0${name}`)) continue;
			const hit = info.names[name];
			if (hit) await visit(resolve(hit[0], file, src), hit[1] === 'default' ? null : [hit[1]]);
			else if (!info.own?.has(name)) for (const spec of info.stars) await visit(resolve(spec, file, src), [name], true);
		}
	};
	await visit(entry, null);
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
	// a branch run (src/branch.mjs) points these at its own checkout and output folder
	const monorepo = process.env.ONE_SOURCE_MONOREPO || config.monorepo;
	const out = process.env.ONE_SOURCE_OUT ? `${process.env.ONE_SOURCE_OUT}/history.json` : 'data/history.json';
	const screens = {};
	const keys = new Set(JSON.stringify(JSON.parse(await readFile('data/mpm-body.json', 'utf8')).sections).match(/OP20-\d+/g) || []);
	const reach = {}; // service -> file -> number of pages that reach it
	for (const name of (await readdir('screens')).filter((f) => f.endsWith('.json'))) {
		const screen = JSON.parse(await readFile(`screens/${name}`, 'utf8'));
		const src = join(monorepo, config.services[screen.service].src);
		if (!reach[screen.service]) {
			const count = (reach[screen.service] = {});
			for (const page of await walk(join(src, 'pages'))) for (const f of await closure(page, src)) count[f] = (count[f] || 0) + 1;
		}
		const page = join(monorepo, screen.source);
		const files = [...(await closure(page, src))].filter((f) => f === page || reach[screen.service][f] <= SHARED).map((f) => relative(monorepo, f));
		const out = execFileSync('git', ['-C', monorepo, 'log', '--no-merges', '--date=short', '--format=%x1e%h%x1f%ad%x1f%s', '--name-only', '--', ...files], { encoding: 'utf8', maxBuffer: 1 << 28 });
		const commits = parseLog(out);
		for (const c of commits) for (const k of c.keys) keys.add(k);
		screens[name.replace(/\.json$/, '')] = { files, commits };
		console.log(`${name}: ${files.length} files, ${commits.length} commits`);
	}
	const issues = {};
	const list = [...keys];
	for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(async (k) => (issues[k] = await jira(k))));
	const branch = process.env.ONE_SOURCE_LABEL || execFileSync('git', ['-C', monorepo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
	await writeFile(out, JSON.stringify({ fetchedAt: new Date().toISOString().slice(0, 10), branch, screens, issues }, null, '\t'));
	console.log(`history: ${list.length} tickets, ${Object.values(issues).filter(Boolean).length} with a Jira title`);
}
