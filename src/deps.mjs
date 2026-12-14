// Which screens a set of changed monorepo files can change, so a branch run re-captures only those (src/branch.mjs).
// A screen is its page file plus everything that page and the app shell import, followed into the shared packages and
// into the stylesheets. When a changed file cannot be traced to screens this way (a config file, an image, the lockfile)
// every screen it could reach is re-captured: a wasted capture is cheaper than a stale screen.
import { existsSync, statSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { closure, list, resolveImport } from './history.mjs';

const isFile = (p) => existsSync(p) && statSync(p).isFile();
// files that are only ever used through an import, so one that no screen reaches cannot change a screen
const TRACED = /\.(?:[cm]?[jt]sx?|s?css|json)$/;
// types only (.d.ts) are gone by the time the code runs
const NOISE = /\.(?:test|spec|stories)\.[^/]+$|\.d\.ts$|\.md$|(?:^|\/)(?:__tests__|__mocks__|docs|jenkins|aws|coverage|\.storybook)\//;
const GLOBAL = /^(?:yarn\.lock|package\.json|\.yarnrc\.yml|\.pnp\.[^/]+|tsconfig[^/]*\.json)$/;
const SHELL = ['pages/_app.tsx', 'pages/_app.ts', 'pages/_document.tsx', 'middleware.ts', 'instrumentation.ts', 'instrumentation-client.ts'];

// the src folder of the service or package a file belongs to: `app/…` means that folder, in every package
const ownSrc = (root, file) => {
	const [kind, name, src] = file.slice(root.length + 1).split('/');
	return (kind === 'services' || kind === 'packages') && src === 'src' ? join(root, kind, name, 'src') : null;
};

export const resolveDeep = (root) => {
	// one answer per (import path, folder): every lookup is several file checks, and the same imports repeat in every screen
	const memo = new Map();
	return (spec, from, src) => {
		const key = `${spec}\0${dirname(from)}`;
		if (!memo.has(key)) memo.set(key, find(root, spec, from, src));
		return memo.get(key);
	};
};
function find(root, spec, from, src) {
	const pkg = spec.match(/^@encarpkg\/([\w-]+)\/?(.*)$/);
	if (!pkg) return resolveImport(spec, from, ownSrc(root, from) || src);
	// the services load a package's dist/, which is built from src/entries/<name> (design) or src/index (api, shared)
	const pkgSrc = join(root, 'packages', pkg[1], 'src');
	return resolveImport(`app/entries/${pkg[2] || 'index'}`, from, pkgSrc) || resolveImport(`app/${pkg[2] || 'index'}`, from, pkgSrc);
}

function resolveSass(spec, from, root) {
	const own = ownSrc(root, from);
	const bases = spec.startsWith('app/') && own ? [join(own, spec.slice(4))]
		: /^@encar\/[\w-]+\//.test(spec) ? [join(root, 'services', spec.slice(7))]
		// next to the file, then the load paths: the package root (design) and <service>/styles (Next sassOptions)
		: [join(dirname(from), spec), ...(own ? [join(dirname(own), spec), join(dirname(own), 'styles', spec)] : [])];
	for (const b of bases) {
		const hit = [b, `${b}.scss`, join(dirname(b), `_${basename(b)}.scss`), join(dirname(b), `_${basename(b)}`), join(b, 'index.scss'), join(b, '_index.scss'), `${b}.css`].find(isFile);
		if (hit) return hit;
	}
}

// The top-level statements of a file as named pieces: { name, text, body }. `body` is where uses of other names are
// looked for. Statements that cannot be tied to a name (side effects, `export default <expr>`) come back in `loose`.
function pieces(code) {
	const chunks = [];
	for (const line of code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').split('\n')) {
		if (!line.trim()) continue;
		// a statement starts at the left margin; a closing bracket there still belongs to the one above
		if (!chunks.length || /^[^\s})\]]/.test(line)) chunks.push('');
		chunks[chunks.length - 1] += `${line.trim()}\n`;
	}
	const named = [];
	const loose = [];
	for (const text of chunks) {
		const decl = text.match(/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class|type|interface|enum|namespace)\s+([\w$]+)/);
		const from = text.match(/from\s*['"]([^'"]+)['"]\s*;?\s*$/)?.[1];
		const braces = text.match(/^(?:import|export)\s+(?:type\s+)?[^{'"]*\{([^}]*)\}/)?.[1];
		// a type or interface is gone when the code runs: changing one changes no screen by itself
		if (decl) named.push({ name: decl[1], text, body: text, type: /^(?:export\s+)?(?:declare\s+)?(?:type|interface)\s/.test(text) });
		else if (/^export\s*\*\s*from/.test(text) && from) named.push({ name: `* ${from}`, text, body: '' });
		else if (/^export\s*\*\s*as\s/.test(text) && from) named.push({ name: text.match(/as\s+([\w$]+)/)[1], text, body: '' });
		else if (/^import\s/.test(text) && from) {
			const clause = text.slice(6, text.lastIndexOf('from'));
			for (const [a, b] of braces != null ? list(braces) : []) named.push({ name: b || a, text: `${from} ${a}`, body: '' });
			const ns = clause.match(/\*\s*as\s+([\w$]+)/);
			if (ns) named.push({ name: ns[1], text: `${from} *`, body: '' });
			const def = clause.replace(/\{[^}]*\}|\*\s*as\s+[\w$]+|,|\btype\b/g, '').trim();
			if (def) named.push({ name: def, text: `${from} default`, body: '' });
		} else if (/^export\s/.test(text) && braces != null) {
			for (const [a, b] of list(braces)) named.push({ name: b || a, text: `${from || ''} ${a}`, body: from ? '' : a });
		} else loose.push(text);
	}
	return { named, loose: loose.sort().join('\0') };
}

// The names whose meaning differs between two versions of a file: the declarations that changed, plus everything in the
// file that uses one of them. null when the change cannot be tied to names, i.e. the whole file counts as changed.
export function changedNames(before, after) {
	const [a, b] = [pieces(before), pieces(after)];
	if (a.loose !== b.loose) return null;
	const byName = (ps) => ps.named.reduce((m, p) => m.set(p.name, (m.get(p.name) || '') + p.text), new Map());
	const [was, is] = [byName(a), byName(b)];
	const types = new Set([...a.named, ...b.named].filter((p) => p.type).map((p) => p.name));
	const changed = new Set([...was.keys(), ...is.keys()].filter((n) => was.get(n) !== is.get(n) && !types.has(n)));
	const uses = (body, n) => body.includes(n) && new RegExp(`(?<![\\w$])${n.replace(/[$]/g, '\\$&')}(?![\\w$])`).test(body);
	for (let grew = true; grew; ) {
		grew = false;
		for (const p of [...a.named, ...b.named]) if (p.body && !changed.has(p.name) && [...changed].some((n) => !n.startsWith('*') && uses(p.body, n))) grew = !!changed.add(p.name);
	}
	return changed;
}

const codeOf = async (dir) => (await readdir(dir, { recursive: true }).catch(() => [])).filter((f) => /\.(?:[cm]?[jt]sx?|s?css)$/.test(f) && !NOISE.test(f)).map((f) => join(dir, f));
const resolvers = {};
// Every file `entry` reaches: imports (also into packages/*) and, from each stylesheet, its @use/@import/@forward chain.
// asked: what was imported from each file, `${file}\0${name}` per name and `${file}\0*` when all of it.
export async function reach(entry, src, root, staticOnly = false) {
	const asked = new Set();
	const seen = await closure(entry, src, new Set(), staticOnly, (resolvers[root] ||= resolveDeep(root)), asked);
	const todo = [...seen].filter((f) => /\.s?css$/.test(f));
	for (const file of todo) {
		const code = (await readFile(file, 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
		for (const m of code.matchAll(/@(?:use|import|forward)\s+([^;]+)/g)) {
			for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
				const hit = resolveSass(s[1], file, root);
				if (hit && !seen.has(hit)) todo.push(hit), seen.add(hit);
			}
		}
	}
	return { files: seen, asked };
}

// changed: paths relative to the monorepo root. screens: [{ file, service, source }].
// before(path): that file's text before the change, or null. With it a changed code file only counts for the screens
// that import one of the names that changed in it; without it, for every screen that reaches the file.
// Returns Map(screen file -> the changed file that makes it need a new capture).
export async function affected(changed, screens, root, config, before = async () => null) {
	const set = new Map();
	for (const f of changed) {
		const was = /\.[jt]sx?$/.test(f) && isFile(join(root, f)) ? await before(f) : null;
		set.set(join(root, f), was == null ? null : changedNames(was, await readFile(join(root, f), 'utf8')));
	}
	const hit = new Map();
	const used = new Set();
	const reaches = new Map(); // screen file -> every file it reaches
	const cache = new Map();
	const reachOf = (file, src, staticOnly) => cache.get(file) || cache.set(file, reach(file, src, root, staticOnly)).get(file);
	for (const s of screens) {
		const service = config.services[s.service];
		const src = join(root, service.src);
		const page = join(root, s.source);
		if (!isFile(page)) { hit.set(s.file, `${s.source} (파일 없음)`); continue; }
		// a react-router app file lazy-loads every page: following import() there would tie each screen to all the others
		const shell = service.router === 'react-router' ? [join(src, service.entry)] : SHELL.map((f) => join(src, f)).filter(isFile);
		reaches.set(s.file, new Set());
		for (const { files, asked } of [await reachOf(page, src, false), ...(await Promise.all(shell.map((f) => reachOf(f, src, service.router === 'react-router'))))]) {
			for (const f of files) {
				used.add(f);
				reaches.get(s.file).add(f);
				if (hit.has(s.file) || !set.has(f)) continue;
				const names = set.get(f);
				const whole = !names || asked.has(`${f}\0*`);
				const by = whole ? [] : [...names].filter((n) => asked.has(`${f}\0${n}`));
				if (whole || by.length) hit.set(s.file, f.slice(root.length + 1) + (by.length ? ` (${by.join(', ')})` : ''));
			}
		}
	}
	const dirOf = (name) => config.services[name].src.split('/')[1];
	const text = new Map();
	const read = (file) => text.get(file) || text.set(file, readFile(file, 'utf8').catch(() => '')).get(file);
	for (const f of changed) {
		if (used.has(join(root, f)) || NOISE.test(f)) continue;
		// a file under public/ is used by its name: only the screens whose code names it, or every screen of the service
		// when the page shell (index.html) names it or nothing does (the name may be built at run time)
		const pub = f.match(/^services\/([^/]+)\/public\/(.+)$/);
		if (pub) {
			const name = basename(pub[2]);
			const mine = screens.filter((s) => !hit.has(s.file) && dirOf(s.service) === pub[1]);
			const shell = (await Promise.all(['index.html', 'public/index.html'].map((h) => read(join(root, 'services', pub[1], h))))).some((t) => t.includes(name));
			const users = shell ? mine : [];
			if (!shell) for (const s of mine) for (const file of reaches.get(s.file)) if (/\.(?:[cm]?[jt]sx?|s?css)$/.test(file) && (await read(file)).includes(name)) { users.push(s); break; }
			// named in code no captured screen reaches: no screen shows it
			const anyone = shell || users.length || (await Promise.all((await codeOf(join(root, 'services', pub[1], 'src'))).map(read))).some((t) => t.includes(name));
			for (const s of anyone ? users : mine) hit.set(s.file, f);
			continue;
		}
		const [kind, name] = f.split('/');
		const inSrc = /^(?:services|packages)\/[^/]+\/src\//.test(f) && TRACED.test(f);
		const wide = kind === 'packages' ? !inSrc : kind === 'services' ? !inSrc : GLOBAL.test(f);
		if (!wide) continue;
		for (const s of screens) if (!hit.has(s.file) && (kind !== 'services' || dirOf(s.service) === name)) hit.set(s.file, f);
	}
	return hit;
}
