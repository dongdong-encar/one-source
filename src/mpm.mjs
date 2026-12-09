// Reads the MPM pages from Confluence and writes data/mpm.json (screenname -> policy sections)
// and data/mpm-body.json (every section's text, verbatim, for search). Read-only: GET requests only.
// Needs CONFLUENCE_EMAIL and CONFLUENCE_TOKEN in the environment.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const BASE = 'https://encar.atlassian.net/wiki';
const ROOT = '105644046'; // MPM 통합본: holds the mapping table, its children are the 14 parts

const ENTITIES = { middot: '·', amp: '&', rarr: '→', harr: '↔', quot: '"', lt: '<', gt: '>', nbsp: ' ', ne: '≠', ge: '≥', le: '≤', times: '×', minus: '−', alpha: 'α', prime: '′', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', ndash: '–', mdash: '—', sdot: '⋅', larr: '←' };
// unknown named entities are left as written rather than guessed
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENTITIES[e] ?? m)));
// inline tags vanish (so "<strong>탁송예약</strong>이" stays one word), block tags become a space
export const toText = (html) => decode(html.replace(/<\/?(strong|em|code|span|sup|sub|u|a|b|i)\b[^>]*>/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Section body as display HTML: structure tags only, every attribute dropped except cell spans, macros reduced to their text.
// The page inserts this with innerHTML, so nothing outside KEEP may pass (no links, scripts, styles or handlers).
const KEEP = new Set(['p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'code', 'b', 'i', 'u', 'sup', 'sub', 'br']);
const escText = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const toHtml = (html) =>
	html
		.replace(/<ac:parameter\b[^>]*>.*?<\/ac:parameter>/gs, '')
		.replace(/<!\[CDATA\[(.*?)\]\]>/gs, (m, t) => escText(t))
		.replace(/<!--.*?-->/gs, '')
		.replace(/<(\/?)([a-zA-Z][\w:-]*)([^>]*)>/g, (m, close, name, attrs) => {
			if (!KEEP.has(name)) return ' ';
			if (close) return `</${name}>`;
			const spans = name === 'td' || name === 'th' ? [...attrs.matchAll(/\b(colspan|rowspan)="(\d+)"/g)].map(([, k, v]) => ` ${k}="${v}"`).join('') : '';
			return `<${name}${spans}>`;
		})
		.replace(/<(?![/a-z])/g, '&lt;')
		.replace(/\s+/g, ' ')
		.trim();

const pageUrl = (id, anchor) => `${BASE}/spaces/C2X/pages/${id}${anchor ? `#${anchor}` : ''}`;

// Mapping table rows: a cell with <code>SCREENNAME</code><em>display order</em>, followed by a cell of links to policy sections.
export function parseMapping(html, idByTitle) {
	const screens = {};
	for (const [, row] of html.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) {
		const cells = [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => m[1]);
		const at = cells.findIndex((c) => c.includes('<code>'));
		if (at < 0) continue;
		const sections = [...(cells[at + 1] || '').matchAll(/<ac:link ac:anchor="([^"]+)">\s*<ri:page ri:content-title="([^"]+)"[^>]*\/>\s*<ac:link-body>(.*?)<\/ac:link-body>/gs)].map(([, anchor, title, body]) => {
			const [mpm, ...rest] = toText(body).split(' ');
			const id = idByTitle[decode(title)];
			if (!id) throw new Error(`mapping table links to an unknown page: ${decode(title)}`);
			return { mpm, title: rest.join(' '), url: pageUrl(id, anchor) };
		});
		for (const [, name] of cells[at].matchAll(/<code>([^<]+)<\/code>/g)) {
			const entry = (screens[decode(name)] ??= { displayOrder: toText(cells[at].match(/<em>(.*?)<\/em>/s)?.[1] || ''), sections: [] });
			for (const s of sections) if (!entry.sections.some((e) => e.url === s.url)) entry.sections.push(s);
		}
	}
	return screens;
}

// One entry per heading. Anchor macros sit in short label paragraphs right before the heading they name,
// so that run (anchor + label) is cut off the previous section and its anchor becomes this section's link.
// ponytail: "short" = under 120 chars of text between anchor and heading; a longer gap is treated as body text.
export function parseSections(html, id) {
	const marks = [...html.matchAll(/ac:name="anchor"[^>]*>\s*<ac:parameter ac:name="">([^<]+)<|<h([1-6])[^>]*>(.*?)<\/h\2>/gs)];
	const sections = [];
	let from = 0; // where the current section's body starts
	let anchors = [];
	let inherited = '';
	for (const m of marks) {
		if (m[1]) {
			anchors.push({ name: m[1], pos: html.lastIndexOf('<p', m.index) });
			continue;
		}
		const run = anchors.filter((a) => a.pos >= from && toText(html.slice(a.pos, m.index)).length < 120);
		const cut = run.length ? run[0].pos : m.index;
		if (sections.length) Object.assign(sections.at(-1), { text: toText(html.slice(from, cut)), html: toHtml(html.slice(from, cut)) });
		const anchor = (run.findLast((a) => a.name.startsWith('s-')) || run.at(-1))?.name;
		if (anchor) inherited = anchor;
		sections.push({ level: +m[2], heading: toText(m[3]), url: pageUrl(id, anchor || inherited), text: '', html: '' });
		from = m.index + m[0].length;
		anchors = [];
	}
	if (sections.length) Object.assign(sections.at(-1), { text: toText(html.slice(from)), html: toHtml(html.slice(from)) });
	return sections;
}

async function get(path) {
	const { CONFLUENCE_EMAIL: email, CONFLUENCE_TOKEN: token } = process.env;
	if (!email || !token) throw new Error('CONFLUENCE_EMAIL and CONFLUENCE_TOKEN must be set');
	const res = await fetch(`${BASE}/api/v2${path}`, { headers: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` } });
	if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
	return res.json();
}
const page = (id) => get(`/pages/${id}?body-format=storage`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const root = await page(ROOT);
	// ponytail: one page of children (limit 100); follow _links.next if MPM grows past 100 parts
	const children = (await get(`/pages/${ROOT}/children?limit=100`)).results;
	const idByTitle = Object.fromEntries(children.map((c) => [c.title, c.id]));
	const screens = parseMapping(root.body.storage.value, idByTitle);

	const pages = [];
	const body = [];
	for (const c of children) {
		const p = await page(c.id);
		const mpm = p.title.match(/MPM-\d+/)?.[0] || '';
		pages.push({ id: p.id, title: p.title, version: p.version.number, updatedAt: p.version.createdAt });
		for (const s of parseSections(p.body.storage.value, p.id)) body.push({ mpm, ...s });
	}

	const fetchedAt = new Date().toISOString().slice(0, 10);
	const source = `Confluence C2X · MPM 통합본 (pageId ${ROOT}) v${root.version.number}`;
	await writeFile('data/mpm.json', JSON.stringify({ fetchedAt, source, totalScreennames: Object.keys(screens).length, screens }, null, '\t'));
	await writeFile('data/mpm-body.json', JSON.stringify({ fetchedAt, pages, sections: body }, null, '\t'));
	console.log(`mpm: ${Object.keys(screens).length} screennames, ${pages.length} pages, ${body.length} sections`);
}
