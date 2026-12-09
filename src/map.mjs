// Writes map.json: every page of the configured services and the moves between them, read from the FE source.
// usage: node src/map.mjs [--check]     (--check prints how each step of the saved funnels shows up in the map)
// Read-only. A destination that cannot be read from the code is recorded as "unresolved", never guessed.
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractScreennames } from './extract.mjs';
import { closure } from './history.mjs';

// Comments become spaces (newlines stay), so offsets and line numbers still point at the original file.
export function stripComments(code) {
	let out = '';
	for (let i = 0; i < code.length; ) {
		const c = code[i];
		if (c === "'" || c === '"' || c === '`') {
			const j = closeOf(code, i);
			out += code.slice(i, j);
			i = j;
		} else if (c === '/' && code[i + 1] === '/') {
			let j = i;
			while (j < code.length && code[j] !== '\n') j++;
			out += ' '.repeat(j - i);
			i = j;
		} else if (c === '/' && code[i + 1] === '*') {
			const end = code.indexOf('*/', i + 2);
			const j = end < 0 ? code.length : end + 2;
			out += code.slice(i, j).replace(/[^\n]/g, ' ');
			i = j;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

// Module-level string constants: `const A = '/x'` and the string entries of `const B = { KEY: '/y' }` (as "B.KEY").
// Only `const` at the start of a line, so a value that can change or lives inside a function is never taken.
export function constsOf(code) {
	const src = stripComments(code);
	const out = {};
	for (const m of src.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?=['"`])/gm)) {
		const end = closeOf(src, m.index + m[0].length);
		// a template is kept with a leading backtick, so the reader fills its ${…} from the other constants
		if (!src.slice(m.index, end).includes('\n')) out[m[1]] = (src[end - 1] === '`' && src.slice(m.index + m[0].length, end).includes('${') ? '`' : '') + src.slice(m.index + m[0].length + 1, end - 1);
	}
	for (const m of src.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*\{\s*$([\s\S]*?)^\}/gm)) {
		let depth = 0;
		for (const line of m[2].split('\n')) {
			const entry = depth === 0 && line.match(/^\s*(?:([A-Za-z_$][\w$]*)|['"]([^'"]+)['"])\s*:\s*(['"`])([^'"`]*)\3\s*,?\s*$/);
			if (entry && !entry[4].includes('${')) out[`${m[1]}.${entry[1] || entry[2]}`] = entry[4];
			depth += (line.match(/[{[(]/g) || []).length - (line.match(/[}\])]/g) || []).length;
		}
	}
	// the one-line form: const B = { KEY: '/y' };
	for (const m of src.matchAll(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*\{([^{}\n]*)\}/gm))
		for (const e of m[2].matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(['"`])([^'"`$]*)\2\s*(?:,|$)/g)) out[`${m[1]}.${e[1]}`] = e[3];
	return out;
}

// Index just past the bracket/quote that closes the one opening at `i`.
function closeOf(s, i) {
	const open = s[i];
	if (open === "'" || open === '"' || open === '`') {
		let j = i + 1;
		while (j < s.length && s[j] !== open) {
			if (open === '`' && s[j] === '$' && s[j + 1] === '{') j = closeOf(s, j + 1); // a template inside ${ } is not the end
			else j += s[j] === '\\' ? 2 : 1;
		}
		return j + 1;
	}
	let depth = 0;
	for (let j = i; j < s.length; j++) {
		const c = s[j];
		if (c === "'" || c === '"' || c === '`') j = closeOf(s, j) - 1;
		else if ('([{'.includes(c)) depth++;
		else if (')]}'.includes(c) && --depth === 0) return j + 1;
	}
	return s.length;
}

// Splits at the first top-level occurrence of `ch` (outside brackets and strings). `?.` and `??` are not a ternary "?".
function splitTop(s, ch) {
	for (let j = 0; j < s.length; j++) {
		const c = s[j];
		if ('\'"`([{'.includes(c)) j = closeOf(s, j) - 1;
		else if (c === ch) {
			if (ch === '?' && (s[j + 1] === '.' || s[j + 1] === '?' || s[j - 1] === '?')) continue;
			return [s.slice(0, j), s.slice(j + 1)];
		}
	}
	return null;
}

// The argument that follows a trigger: up to the first top-level , ; or closing bracket. An assignment may also end at a
// line break, unless the next line continues the expression.
function argAt(src, i) {
	for (let j = i; j < src.length; j++) {
		const c = src[j];
		if ('\'"`([{'.includes(c)) j = closeOf(src, j) - 1;
		else if (',;)]}'.includes(c)) return src.slice(i, j);
		else if (c === '\n' && !/^\s*[?:+.&|]/.test(src.slice(j + 1)) && !/[?:+&|=(]\s*$/.test(src.slice(i, j))) return src.slice(i, j);
	}
	return src.slice(i);
}

const SKIP = Symbol('not a move to another screen');
const cutQuery = (s) => {
	for (let j = 0; j < s.length; j++) {
		if (s[j] === '$' && s[j + 1] === '{') j = closeOf(s, j + 1) - 1;
		else if (s[j] === '?' || s[j] === '#') return s.slice(0, j);
	}
	return s;
};

function readString(text, hosts) {
	let service = null;
	const host = text.match(/^\$\{\s*([\w$.]+)\s*\}/);
	if (host) {
		service = hosts[host[1]];
		if (!service) return null;
		text = text.slice(host[0].length) || '/';
	}
	if (/^(https?:|\/\/|[a-z][a-z0-9+.-]*:|#)/i.test(text)) return SKIP; // other sites, tel:, mailto:, app schemes, in-page anchors
	if (!text.startsWith('/')) return service && (text.startsWith('?') || text.startsWith('#')) ? { service, path: '/' } : null;
	const path = cutQuery(text);
	// "/${x}" or "/a${x}": the first segment is not written in the code, so only the service is known
	return { service, path: service && /^\/[^/]*\$\{/.test(path) && !/^\/\$\{[^}]*\}\/./.test(path) ? null : path };
}

// A template's text with fixed constants filled in; `${c ? 'a' : 'b'}` with two literal arms becomes two texts.
function expandTemplate(text, consts) {
	for (let j = text.indexOf('${'); j >= 0; j = text.indexOf('${', j + 2)) {
		const end = closeOf(text, j + 1);
		const inner = text.slice(j + 2, end - 1).trim();
		if (inner in consts) return expandTemplate(text.slice(0, j) + consts[inner].replace(/^`/, '') + text.slice(end), consts);
		const arms = splitTop(inner, '?') && splitTop(splitTop(inner, '?')[1], ':');
		const lit = arms?.map((a) => a.trim().match(/^(['"])([^'"]*)\1$/)?.[2]);
		if (lit?.every((v) => v != null)) return lit.flatMap((v) => expandTemplate(text.slice(0, j) + v + text.slice(end), consts));
	}
	return [text];
}

// One expression -> list of targets. null = could not be read, SKIP = readable but not a move to another screen.
function readExpr(expr, consts, hosts) {
	expr = expr.trim().replace(/\s+as\s+\w+$/, '');
	while (expr.startsWith('(') && closeOf(expr, 0) === expr.length) expr = expr.slice(1, -1).trim();
	if (!expr) return [null];
	const ternary = splitTop(expr, '?');
	if (ternary) {
		const arms = splitTop(ternary[1], ':');
		return arms ? [...readExpr(arms[0], consts, hosts), ...readExpr(arms[1], consts, hosts)] : [null];
	}
	const q = expr[0];
	if (q === "'" || q === '"' || q === '`') {
		const end = closeOf(expr, 0);
		const text = expr.slice(1, end - 1);
		const rest = expr.slice(end).trim();
		if (!rest) return (q === '`' ? expandTemplate(text, consts) : [text]).map((t) => readString(t, hosts));
		// glued to something else: the path is complete only if the literal already reached the query
		return [/^\+/.test(rest) && cutQuery(text) !== text ? readString(text, hosts) : null];
	}
	if (q === '{') {
		const body = expr.slice(1, closeOf(expr, 0) - 1);
		const at = body.search(/(^|[,{\s])pathname\s*:/);
		if (at < 0) return [/(^|[,{\s])(query|hash)\b/.test(body) ? SKIP : null];
		const value = argAt(body, body.indexOf(':', at) + 1);
		return readExpr(value, consts, hosts);
	}
	if (/^(router|window\.location|location)\.(pathname|asPath|href|route)$/.test(expr)) return [SKIP]; // the page it is already on
	if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(expr)) {
		if (!(expr in consts)) return [null];
		const v = consts[expr];
		return v.startsWith('`') ? expandTemplate(v.slice(1), consts).map((t) => readString(t, hosts)) : [readString(v, hosts)];
	}
	return [null];
}

const TRIGGER = /(?:\b(?:router|history)\.(?:push|replace)\(|<(?:Link|NavLink|Redirect)\b[^<>]*?\sto=|\blocation\.href\s*=(?![=])|\blocation\.(?:replace|assign)\(|\bwindow\.open\(|<(?:Link|a)\b[^<>]*?\shref=|\bredirect:\s*\{[^{}]*?\bdestination:)\s*/g;

// Every place in one file that moves to another address.
// ponytail: an <a>/<Link> whose earlier attributes contain ">" (an arrow function) is not seen; parse JSX if that matters.
export function findNavs(code, consts, hosts) {
	const src = stripComments(code);
	const lines = code.split('\n');
	const out = [];
	// const { push } = useRouter();  push('/x')
	const bare = [...new Set([...src.matchAll(/\{([^{}]*)\}\s*=\s*use(?:Router|History)\(\)/g)].flatMap((m) => m[1].match(/\b(push|replace)\b(?!\s*:)/g) || []))];
	const hits = [...src.matchAll(TRIGGER), ...(bare.length ? src.matchAll(new RegExp(`(?<![.\\w$])(?:${bare.join('|')})\\(\\s*`, 'g')) : [])];
	for (const m of hits) {
		const start = m.index + m[0].length;
		const jsx = m[0].startsWith('<');
		let expr;
		if (jsx) expr = src[start] === '{' ? src.slice(start + 1, closeOf(src, start) - 1) : src.slice(start, closeOf(src, start));
		else expr = argAt(src, start);
		const targets = readExpr(expr, consts, hosts).filter((t) => t !== SKIP);
		if (!targets.length) continue;
		const line = src.slice(0, m.index).split('\n').length;
		out.push({ line, raw: lines[line - 1].trim().slice(0, 160), targets });
	}
	return out;
}

// The <Route> tags of one react-router file. A path is { abs: '/x' } (written out), { rel: '/x' } (below the route that
// mounts this file, from `${url}/x`) or null (not readable). ":id" becomes "[id]"; an optional ":id?" gives two paths.
export function routeTags(code) {
	const src = stripComments(code);
	const out = [];
	const spans = [];
	const params = (p) => {
		const segs = p.split('/').map((seg) => seg.replace(/^:([\w$]+)(\([^)]*\))?/, '[$1]'));
		const opt = segs.findIndex((seg) => seg.endsWith('?'));
		return opt < 0 ? [segs.join('/')] : [segs.slice(0, opt).join('/'), segs.map((seg) => seg.replace(/\?$/, '')).join('/')];
	};
	const one = (expr) => {
		expr = expr.trim();
		const q = expr[0];
		if (/^(url|path|match\.url|match\.path|props\.match\.url|props\.match\.path)$/.test(expr)) return [{ rel: '' }];
		if (!"'\"`".includes(q) || closeOf(expr, 0) !== expr.length) return [null];
		const text = expr.slice(1, -1);
		const parent = q === '`' && text.match(/^\$\{\s*(url|path|match\.url|match\.path|props\.match\.url|props\.match\.path)\s*\}/);
		const rest = parent ? text.slice(parent[0].length) : text;
		if (rest.includes('${') || rest.includes('*') || (!parent && !rest.startsWith('/'))) return [null];
		return params(rest).map((p) => (parent ? { rel: p.replace(/\/$/, '') } : { abs: p.replace(/(.)\/$/, '$1') }));
	};
	for (const m of src.matchAll(/<Route\b/g)) {
		let end = m.index + 6;
		while (end < src.length && src[end] !== '>') end = '\'"`{'.includes(src[end]) ? closeOf(src, end) : end + 1;
		const tag = src.slice(m.index, end);
		const at = tag.search(/\spath=/);
		if (at < 0) continue;
		const v = at + tag.slice(at).indexOf('=') + 1;
		const expr = tag[v] === '{' ? tag.slice(v + 1, closeOf(tag, v) - 1).trim() : tag.slice(v, closeOf(tag, v));
		const paths = expr.startsWith('[') ? expr.slice(1, -1).split(',').filter((x) => x.trim()).flatMap(one) : one(expr);
		// a route written inside another route's render: `${match.path}/x` is below that route, `${url}/x` is not
		const outer = spans.findLastIndex((sp) => sp && m.index > sp[0] && m.index < sp[1]);
		spans.push([m.index, end]);
		if (outer >= 0) {
			out[outer].section = true;
			out[outer].component = null;
			if (/^[`'"]?\$?\{?\s*(match|props\.match)\./.test(expr) || /^(match|props\.match)\./.test(expr)) for (const p of paths) if (p) p.below = outer;
		}
		const component = tag.match(/\scomponent=\{\s*([A-Z][\w$]*)\s*\}/)?.[1] || tag.slice(Math.max(0, tag.search(/\s(component|render|children)=/))).match(/<([A-Z][\w$.]*)/)?.[1] || null;
		out.push({ line: src.slice(0, m.index).split('\n').length, paths, component });
	}
	return out;
}

const DYNAMIC = /^\[[^\]]+\]$/;
// The page an address lands on: a static page first, otherwise a dynamic page when exactly one fits.
// A segment that is one whole `${…}` only fits a `[x]` position; if a static page could also sit there the answer is unknown.
export function matchRoute(path, routes) {
	path = cutQuery(path).replace(/\/+$/, '') || '/';
	if (routes.includes(path)) return path;
	const segs = path.split('/');
	if (segs.some((s) => s.includes('${') && !/^\$\{[^}]*\}$/.test(s))) return null;
	const fits = routes.filter((r) => {
		const rs = r.split('/');
		return rs.length === segs.length && rs.every((x, i) => (segs[i].startsWith('${') ? true : DYNAMIC.test(x) ? segs[i] !== '' : x === segs[i]));
	});
	if (fits.length !== 1) return null;
	const rs = fits[0].split('/');
	return segs.every((s, i) => !s.startsWith('${') || DYNAMIC.test(rs[i])) ? fits[0] : null;
}

// pages/apply/owner/index.tsx -> /apply/owner. null for files Next does not serve as a page.
export function routeOf(rel) {
	if (!/\.tsx?$/.test(rel) || /\.(test|spec|stories|d)\.tsx?$/.test(rel)) return null;
	const parts = rel.replace(/\.tsx?$/, '').split('/');
	if (parts[0] === 'api' || /^_(app|document|error)$/.test(parts[0])) return null;
	if (parts.at(-1) === 'index') parts.pop();
	return '/' + parts.join('/');
}

// ---- the script ----------------------------------------------------------------------------------------------------

const SHARED = 5; // same line as history.mjs: a file more than 5 screens reach is common code
const IMPORT = /import\s+(?:type\s+)?([^'"]*?)\s*from\s*['"]([^'"]+)['"]|export\s+(\*|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g;

async function walk(dir) {
	const out = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.isDirectory()) out.push(...(await walk(join(dir, e.name))));
		else out.push(join(dir, e.name));
	}
	return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { resolveImport } = await import('./history.mjs');
	const config = JSON.parse(await readFile('config.json', 'utf8'));
	const MONOREPO = process.env.ONE_SOURCE_MONOREPO || config.monorepo;
	const OUT = process.env.ONE_SOURCE_OUT;
	const rel = (f) => relative(MONOREPO, f);

	// What a file offers to the files that import it: exported string constants and names that hold a service address.
	const facts = new Map();
	const factsOf = async (file, src) => {
		if (facts.has(file)) return facts.get(file);
		const fact = { code: '', consts: {}, exported: {}, hosts: {}, imports: [] };
		facts.set(file, fact); // set first: import cycles end here
		if (!/\.[jt]sx?$/.test(file)) return fact;
		const code = (fact.code = await readFile(file, 'utf8'));
		const clean = stripComments(code);
		fact.consts = constsOf(code);
		const exportedNames = new Set([...clean.matchAll(/^export\s+const\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]));
		// export { A, B };  (a renamed export is left out: the importer would know it under another name)
		for (const m of clean.matchAll(/^export\s*\{([^}]*)\}\s*;?\s*$/gm)) for (const n of m[1].split(',')) if (/^\s*[A-Za-z_$][\w$]*\s*$/.test(n)) exportedNames.add(n.trim());
		for (const [k, v] of Object.entries(fact.consts)) if (exportedNames.has(k.split('.')[0])) fact.exported[k] = v;
		// const femHost = process.env.NEXT_PUBLIC_ENCAR_FEM  -> femHost is the fem service. A name bound to two services is dropped.
		const seen = {};
		for (const m of clean.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*process\.env\.(\w+)\s*(?:as\s+string\s*)?[;\n]/g)) (seen[m[1]] ||= new Set()).add(config.hosts[m[2]]);
		for (const [name, set] of Object.entries(seen)) if (set.size === 1 && [...set][0]) fact.hosts[name] = [...set][0];
		fact.exportedHosts = Object.fromEntries(Object.entries(fact.hosts).filter(([k]) => exportedNames.has(k)));
		for (const m of clean.matchAll(IMPORT)) {
			const target = resolveImport(m[2] || m[4], file, src);
			if (!target) continue;
			const clause = m[1] ?? m[3];
			// names this file can use from that module, as { localName: exportedName }; "*" re-exports everything
			const names = clause === '*' ? '*' : Object.fromEntries([...clause.replace(/^[^{]*\{|\}.*$/gs, '').matchAll(/([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?/g)].map((n) => [n[2] || n[1], n[1]]));
			fact.imports.push({ target, names, reexport: m[3] != null });
		}
		// re-exports (barrel files) pass the constants through
		for (const imp of fact.imports.filter((i) => i.reexport)) {
			const from = await factsOf(imp.target, src);
			for (const [k, v] of Object.entries(from.exported)) if (imp.names === '*' || k.split('.')[0] in imp.names) fact.exported[k] ??= v;
			for (const [k, v] of Object.entries(from.exportedHosts || {})) if (imp.names === '*' || k in imp.names) (fact.exportedHosts[k] ??= v);
		}
		return fact;
	};
	// Constants and service names visible inside one file: its own plus the ones it imports by name.
	const scopeOf = async (file, src) => {
		const fact = await factsOf(file, src);
		const consts = { ...fact.consts };
		// config.hostNames: the address constants of the shared package (packages/shared/src/libs/environment.ts), which closure() does not enter
		const hosts = { ...config.hostNames, ...Object.fromEntries(Object.entries(config.hosts).map(([env, s]) => [`process.env.${env}`, s])), ...fact.hosts };
		for (const imp of fact.imports) {
			if (imp.names === '*') continue;
			const from = await factsOf(imp.target, src);
			for (const [local, name] of Object.entries(imp.names)) {
				for (const [k, v] of Object.entries(from.exported)) if (k === name || k.startsWith(`${name}.`)) consts[local + k.slice(name.length)] ??= v;
				if (from.exportedHosts?.[name]) hosts[local] ??= from.exportedHosts[name];
			}
		}
		return { consts, hosts };
	};

	const screens = {};
	const parts = [];
	const pending = []; // { service, from, file, nav }
	const users = new Map(); // file -> number of screens whose code reaches it
	// ---- react-router services (fem): the screens are the leaves of the <Route> tree that starts at the app file ----
	const routeGaps = []; // <Route> tags whose path or component could not be followed
	// The file a JSX name in `file` comes from: a default or named import, followed through index files that re-export or lazy-load it.
	const exportFile = async (file, name, src, depth = 0) => {
		if (depth > 6 || !file) return null;
		const code = stripComments(await readFile(file, 'utf8'));
		const lazy = code.match(new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\s*=[^;]*?import\\(\\s*['"]([^'"]+)['"]`));
		if (lazy) return resolveImport(lazy[1], file, src);
		if (new RegExp(`export\\s+(?:default\\s+)?(?:const|function|class)\\s+${name}\\b`).test(code)) return file;
		for (const m of code.matchAll(/export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
			const hit = m[1].split(',').map((x) => x.trim().split(/\s+as\s+/)).find((x) => (x[1] || x[0]) === name);
			if (hit) return hit[0] === 'default' ? resolveImport(m[2], file, src) : exportFile(resolveImport(m[2], file, src), hit[0], src, depth + 1);
		}
		for (const m of code.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
			const found = await exportFile(resolveImport(m[1], file, src), name, src, depth + 1);
			if (found) return found;
		}
		return bindingFile(file, name, src, depth + 1);
	};
	const bindingFile = async (file, name, src, depth = 0) => {
		const code = stripComments(await readFile(file, 'utf8'));
		const lazy = code.match(new RegExp(`const\\s+${name}\\s*=[^;]*?import\\(\\s*['"]([^'"]+)['"]`));
		if (lazy) return resolveImport(lazy[1], file, src);
		for (const m of code.matchAll(/import\s+([^'"]*?)\s*from\s*['"]([^'"]+)['"]/g)) {
			const def = m[1].match(/^([A-Za-z_$][\w$]*)/)?.[1];
			if (def === name) return resolveImport(m[2], file, src);
			const hit = (m[1].match(/\{([^}]*)\}/)?.[1] || '').split(',').map((x) => x.trim().split(/\s+as\s+/)).find((x) => (x[1] || x[0]) === name);
			if (hit) return exportFile(resolveImport(m[2], file, src), hit[0], src, depth + 1);
		}
		return null;
	};
	const reactRoutes = async (service, src, entry) => {
		const found = new Map(); // route -> file
		const walkRoutes = async (file, prefix, stack) => {
			const code = await readFile(file, 'utf8');
			const tags = routeTags(code);
			for (const tag of tags) {
				const gap = (why) => routeGaps.push({ service, file: rel(file), line: tag.line, why });
				const target = tag.component && (await bindingFile(file, tag.component, src));
				for (const p of tag.paths) {
					if (!p) { gap('경로를 읽지 못함'); continue; }
					const base = p.below == null ? prefix : tags[p.below].routes?.[0];
					if (base == null) { gap('바깥 라우트의 경로를 읽지 못함'); continue; }
					const route = (p.abs ?? base + p.rel) || '/';
					(tag.routes ||= []).push(route === '/' ? '' : route);
					if (tag.section) continue; // only holds the routes written inside it
					// a route that only sends the visitor elsewhere: kept, so that moves to it land somewhere, and marked as such
					if (/^Redirect/.test(tag.component || '')) { if (!found.has(route)) found.set(route, null); continue; }
					if (!target) { gap(`${route}: 화면 컴포넌트 파일을 찾지 못함 (${tag.component || 'render'})`); continue; }
					// a component that has <Route> tags of its own is a section: its screens are below it
					const inner = /\.[jt]sx?$/.test(target) && /<Route\b/.test(stripComments(await readFile(target, 'utf8')));
					if (inner && !stack.includes(target)) await walkRoutes(target, route === '/' ? '' : route, [...stack, target]);
					else if (!found.has(route)) found.set(route, target);
				}
			}
		};
		await walkRoutes(entry, '', [entry]);
		return found;
	};

	for (const [service, { src: srcRel, router, entry }] of Object.entries(config.services)) {
		const src = join(MONOREPO, srcRel);
		if (router === 'react-router') {
			if (!existsSync(join(src, entry))) throw new Error(`${service}: ${join(src, entry)} 파일이 없습니다.`);
			const found = await reactRoutes(service, src, join(src, entry));
			// the app file wraps every screen, as _app does in Next; lazily loaded pages are other screens, not this one's code
			const appFiles = await closure(join(src, entry), src, new Set(), true);
			const closures = new Map();
			for (const [route, file] of found) {
				if (!file) { screens[`${service}:${route}`] = { id: `${service}:${route}`, service, route, file: rel(join(src, entry)), kind: 'redirect', screennames: [], capture: null, files: new Set() }; continue; }
				if (!closures.has(file)) closures.set(file, new Set([...(await closure(file, src, new Set(), true)), ...appFiles]));
				screens[`${service}:${route}`] = { id: `${service}:${route}`, service, route, file: rel(file), kind: 'page', screennames: [], capture: null, files: closures.get(file) };
				for (const f of closures.get(file)) users.set(f, (users.get(f) || 0) + 1);
			}
		} else {
		if (!existsSync(join(src, 'pages'))) throw new Error(`${service}: ${join(src, 'pages')} 폴더가 없습니다.`);
		const pages = (await walk(join(src, 'pages'))).filter((f) => routeOf(relative(join(src, 'pages'), f)));
		const closures = new Map();
		// _app wraps every page, so what it imports (error screens, providers) is part of every screen's code
		const appFile = ['_app.tsx', '_app.ts'].map((f) => join(src, 'pages', f)).find(existsSync);
		const appFiles = appFile ? await closure(appFile, src) : new Set();
		for (const f of pages) closures.set(f, new Set([...(await closure(f, src)), ...appFiles]));
		// A file under pages/ that another page imports AND that is named like a component (a components folder, or a
		// leading _ or capital) is a building block, not a screen. A page that another page re-uses (car "/" from /cloned)
		// stays a screen.
		const namedLikePart = (f) => relative(join(src, 'pages'), f).replace(/\/index\.tsx?$|\.tsx?$/, '').split('/').some((seg) => /^(_|[A-Z])|^components$/.test(seg));
		const imported = new Set(pages.filter((f) => namedLikePart(f) && pages.some((p) => p !== f && closures.get(p).has(f))));
		for (const f of pages) {
			if (imported.has(f)) { parts.push({ service, file: rel(f) }); continue; }
			const route = routeOf(relative(join(src, 'pages'), f));
			screens[`${service}:${route}`] = { id: `${service}:${route}`, service, route, file: rel(f), kind: /^\/(404|500|sitemap)(\/|$)/.test(route) ? 'other' : 'page', screennames: [], capture: null, files: closures.get(f) };
			for (const file of closures.get(f)) users.set(file, (users.get(file) || 0) + 1);
		}
		}
		for (const s of Object.values(screens).filter((x) => x.service === service)) {
			const names = new Set();
			for (const file of s.files) {
				const fact = await factsOf(file, src);
				if (users.get(file) === 1) for (const n of extractScreennames(fact.code)) names.add(n);
				// router.back() has no destination in the code: the screen returns to wherever it was opened from
				if (users.get(file) <= SHARED && /\b(router\.back|history\.back)\(/.test(stripComments(fact.code))) s.back = true;
				const { consts, hosts } = await scopeOf(file, src);
				for (const nav of findNavs(fact.code, consts, hosts)) pending.push({ service, from: s.id, file, nav });
			}
			s.screennames = [...names];
		}
	}

	// how a path outside the map is written: a whole ${id} segment as [id]; anything else that is not literal as "…"
	const shown = (path) => {
		const at = path.split('/').findIndex((seg) => seg.includes('${') && !/^\$\{[\w$.]+\}$/.test(seg));
		const segs = path.split('/').map((seg) => seg.replace(/^\$\{([\w$.]+)\}$/, '[$1]'));
		return at < 0 ? segs.join('/') : [...segs.slice(0, at), segs[at].slice(0, segs[at].indexOf('${')) + '…'].join('/');
	};
	const routesOf = (service) => Object.values(screens).filter((s) => s.service === service).map((s) => s.route);
	const edges = new Map();
	const add = (e) => { const key = `${e.from}>${e.to || e.external || `${e.file}:${e.line}`}>${e.kind}`; if (!edges.has(key)) edges.set(key, e); };
	for (const { service, from, file, nav } of pending) {
		const n = users.get(file);
		const at = { from, sharedBy: n, file: rel(file), line: nav.line, raw: nav.raw };
		for (const t of nav.targets) {
			if (!t) { add({ ...at, to: null, external: null, kind: 'unresolved' }); continue; }
			const svc = t.service || service;
			// outside the map: keep what the code says, with ${id} segments shown as [id]; an unreadable path stays unknown
			if (!config.services[svc]) { add({ ...at, to: null, external: `${svc}:${t.path ? shown(t.path) : '(경로 확인 못 함)'}`, kind: 'external' }); continue; }
			const route = t.path && matchRoute(t.path, routesOf(svc));
			if (!route) { add({ ...at, to: null, external: null, kind: 'unresolved' }); continue; }
			const to = `${svc}:${route}`;
			if (to !== from) add({ ...at, to, external: null, kind: n === 1 ? 'direct' : n <= SHARED ? 'shared' : 'common' });
		}
	}

	// captured screens, and the moves a captured case really made
	const captured = await readFile(`${OUT || 'dist'}/capture.json`, 'utf8').then(JSON.parse, () => []);
	const bySource = Object.fromEntries(Object.values(screens).map((s) => [s.file, s]));
	for (const f of (await readdir('screens')).filter((x) => x.endsWith('.json'))) {
		const def = JSON.parse(await readFile(`screens/${f}`, 'utf8'));
		// several routes can render one page file (fem), so the route decides and the source file is only the fallback
		const screen = screens[`${def.service}:${def.route}`] || bySource[def.source];
		if (!screen) continue;
		screen.capture = f.replace('.json', '');
		for (const r of captured.filter((x) => x.file === f && x.finalUrl)) {
			const route = matchRoute(r.finalUrl, routesOf(def.service));
			if (route && `${def.service}:${route}` !== screen.id) add({ from: screen.id, to: `${def.service}:${route}`, external: null, kind: 'observed', sharedBy: 0, file: `screens/${f}`, line: 0, raw: `케이스 ${r.caseId}` });
		}
	}
	// map-links.json: moves that live in the shared design package (the side menu), which closure() does not enter.
	// Written by hand, each with the code line it was read from. ponytail: a list, not a scan of packages/design — the side
	// menu sits on many screens and scanning it would add its ~20 links to every one of them; scan when that is wanted.
	for (const l of await readFile('map-links.json', 'utf8').then(JSON.parse, () => []))
		if (screens[l.from] && screens[l.to]) add({ from: l.from, to: l.to, external: null, kind: 'direct', sharedBy: 1, file: l.file, line: l.line, raw: `${l.via} · ${l.raw}` });

	for (const s of Object.values(screens)) delete s.files;
	const list = [...edges.values()];
	// ---- the index: the same moves, prepared for lookup by screen ----
	// places: every code location that moves somewhere, once. index[id]: where that screen goes (the best evidence per
	// destination), other services it leaves to, its own unreadable moves, and who comes in. Unreadable moves in common
	// code (6+ screens) are listed once in commonUnresolved instead of under every screen.
	const RANK = ['observed', 'direct', 'shared', 'common'];
	const places = [];
	const placeAt = new Map();
	const at = (e) => {
		const key = `${e.file}:${e.line}`;
		if (!placeAt.has(key)) placeAt.set(key, places.push({ file: e.file, line: e.line, raw: e.raw, kind: e.kind === 'external' ? 'external' : e.kind === 'unresolved' ? 'unresolved' : 'screen' }) - 1);
		return placeAt.get(key);
	};
	const index = Object.fromEntries(Object.keys(screens).map((id) => [id, { out: [], ext: [], un: [], in: [] }]));
	const commonUnresolved = new Set();
	const bestOf = (items, key) => {
		const pick = new Map();
		for (const x of items) if (!pick.has(x[key]) || RANK.indexOf(x.kind) < RANK.indexOf(pick.get(x[key]).kind)) pick.set(x[key], x);
		return [...pick.values()].sort((a, b) => RANK.indexOf(a.kind) - RANK.indexOf(b.kind) || a[key].localeCompare(b[key]));
	};
	for (const e of list) {
		const ix = index[e.from];
		if (e.to) ix.out.push({ to: e.to, kind: e.kind, n: e.sharedBy, at: at(e) });
		else if (e.external) ix.ext.push({ to: e.external, kind: e.sharedBy === 1 ? 'direct' : e.sharedBy <= SHARED ? 'shared' : 'common', n: e.sharedBy, at: at(e) });
		else if (e.sharedBy <= SHARED) ix.un.push(at(e));
		else commonUnresolved.add(at(e));
	}
	for (const [id, ix] of Object.entries(index)) {
		ix.out = bestOf(ix.out, 'to');
		ix.ext = bestOf(ix.ext, 'to');
		ix.un = [...new Set(ix.un)];
		for (const o of ix.out) index[o.to].in.push({ from: id, kind: o.kind, n: o.n, at: o.at });
	}
	for (const ix of Object.values(index)) ix.in = bestOf(ix.in, 'from');
	const links = Object.values(index).flatMap((ix) => ix.out);
	const stats = {
		screens: Object.keys(screens).length,
		byService: Object.fromEntries(Object.keys(config.services).map((svc) => [svc, Object.values(screens).filter((x) => x.service === svc).length])),
		captured: Object.values(screens).filter((x) => x.capture).length,
		// counted once per code location, not once per screen that reaches it
		places: { all: places.length, ...Object.fromEntries(['screen', 'external', 'unresolved'].map((k) => [k, places.filter((p) => p.kind === k).length])) },
		// screen-to-screen links, by the best evidence for each pair
		links: Object.fromEntries(RANK.map((k) => [k, links.filter((o) => o.kind === k).length])),
	};
	await writeFile(OUT ? `${OUT}/map.json` : 'data/map.json', JSON.stringify({ builtAt: new Date().toISOString(), screens, parts, routeGaps, places, index, commonUnresolved: [...commonUnresolved], stats }));
	console.log(JSON.stringify(stats), `부품 파일 ${parts.length}개, 따라가지 못한 라우트 ${routeGaps.length}개`);

	if (process.argv.includes('--check')) {
		const idOf = Object.fromEntries(Object.values(screens).filter((s) => s.capture).map((s) => [s.capture, s.id]));
		for (const f of config.funnels) {
			console.log(`\n${f.name}`);
			// a step is an id or { id, from }: it is compared with the screen that opens it, else with the main step before it
			let main = null;
			f.screens.map((x) => (typeof x === 'string' ? { id: x } : x)).forEach((st) => {
				const [from, to] = [idOf[st.from] || main, idOf[st.id] || (screens[st.id] && st.id)];
				if (!st.from) main = to;
				if (!from) return;
				const found = index[from].out.filter((o) => o.to === to);
				console.log(`  ${from} -> ${to}: ${found.length ? found.map((o) => `${o.kind} (${places[o.at].file}:${places[o.at].line})`).join(', ') : '없음'}`);
			});
		}
	}
}
