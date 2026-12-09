// Exact, explainable search. No ranking model, no fuzzy match: a document is returned only when
// every word of the query (or one of that word's glossary equivalents) literally appears in it.
// Self-contained on purpose: build.mjs inlines this function into the page with toString().
export function search(docs, glossary, query) {
	const norm = (s) => String(s).toLowerCase().replace(/\s+/g, '');
	const words = query.trim().split(/\s+/).filter(Boolean);
	if (!words.length) return { groups: [], hits: [] };

	// Spaces inside a needle are optional ("인스턴트 오퍼" = "인스턴트오퍼"). A needle that starts or ends with a
	// Latin letter or digit must stand alone there, so "IO" does not match inside "registration" or "IO-10" for "IO-1".
	const matcher = (needle) => {
		const body = [...needle].map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
		return new RegExp((/^[a-z0-9]/.test(needle) ? '(?<![a-z0-9])' : '') + body + (/[a-z0-9]$/.test(needle) ? '(?![a-z0-9])' : ''));
	};

	// each query word becomes a group of acceptable strings: itself + what the glossary says it means
	const groups = words.map((word) => {
		const entry = glossary.find((g) => [g.term, ...g.aliases].some((t) => norm(t) === norm(word)));
		const needles = [...new Set([word, ...(entry ? [entry.term, ...entry.aliases, ...entry.match] : [])].map(norm))];
		return { word, entry, needles, tests: needles.map(matcher) };
	});

	const all = (text) => groups.every((g) => g.tests.some((t) => t.test(text)));
	const hits = docs
		.filter((doc) => all(doc.text.toLowerCase()))
		// title matches first; otherwise document order. No scoring beyond that.
		.map((doc) => ({ doc, inTitle: all(String(doc.title ?? '').toLowerCase()) }))
		.sort((a, b) => b.inTitle - a.inTitle);
	return { groups, hits };
}
