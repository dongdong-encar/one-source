// Screennames a source file declares, whether or not a captured case fires them.
// ponytail: regex over one file; move to an AST walk across imports when screens declare names in shared hooks.
export function extractScreennames(source) {
	const names = new Set();
	for (const m of source.matchAll(/(?:screenname:\s*|data-enlog-dt-screenname(?:=|['"]?:\s*))['"]([^'"]+)['"]/g)) names.add(m[1]);
	return [...names];
}
