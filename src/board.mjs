// Lays out every screen on one page. The screens reachable from the start screen grow to the right as a tree:
// the column is the fewest moves from the start, and a screen hangs off the first screen that reaches it.
// The screens the start never reaches go underneath as their own small trees, shelved in rows, one block per group.
export function layout(index, start, heightOf, { w = 180, dx = 320, gap = 24, groupOf = () => '' } = {}) {
	if (!index[start]) return null;
	const depth = {}, parent = {}, kids = {};
	// "common" moves live in code shared by many screens (header, login), so they would tie everything to everything
	const real = (e) => e.kind !== 'common';
	const grow = (root) => {
		depth[root] = 0;
		kids[root] = [];
		let deepest = 0;
		for (const queue = [root]; queue.length; ) {
			const id = queue.shift();
			for (const to of (index[id].out || []).filter((e) => real(e) && index[e.to]).map((e) => e.to).sort()) {
				if (to in depth) continue;
				deepest = Math.max(deepest, (depth[to] = depth[id] + 1));
				parent[to] = id;
				kids[id].push(to);
				kids[to] = [];
				queue.push(to);
			}
		}
		return deepest;
	};
	const nodes = [];
	let cursor = 0;
	const place = (id, x0, rest) => {
		const h = heightOf(id), top = cursor;
		for (const k of kids[id]) place(k, x0, rest);
		// centred on its children when they take more room than the screen itself
		const y = top + Math.max(0, (cursor - gap - top - h) / 2);
		cursor = Math.max(cursor, y + h + gap);
		nodes.push({ id, depth: depth[id], parent: parent[id] || null, x: x0 + depth[id] * dx, y, w, h, ...(rest && { rest: true }) });
	};
	grow(start);
	place(start, 0, false);
	let width = Math.max(...nodes.map((n) => n.x)) + w, height = cursor - gap;

	// first the screens nothing unplaced leads to, then whatever is left (loops)
	const roots = [];
	for (const loops of [false, true])
		for (const id of Object.keys(index).sort()) {
			if (id in depth) continue;
			if (!loops && (index[id].in || []).some((e) => real(e) && e.from !== id && !(e.from in depth))) continue;
			roots.push({ id, group: groupOf(id), cols: grow(id) + 1 });
		}
	roots.sort((a, b) => a.group.localeCompare(b.group) || b.cols - a.cols || a.id.localeCompare(b.id));
	const sections = [], limit = Math.max(width, 12 * dx);
	let group = null, x = 0, y = height, row = 0;
	for (const r of roots) {
		if (r.group !== group) {
			group = r.group;
			y += row + 260;
			sections.push({ label: group, x: 0, y: y - 70, from: nodes.length });
			x = row = 0;
		} else if (x + r.cols * dx - (dx - w) > limit) {
			y += row + gap * 2;
			x = row = 0;
		}
		cursor = y;
		place(r.id, x, true);
		row = Math.max(row, cursor - gap - y);
		x += r.cols * dx;
		width = Math.max(width, x - (dx - w));
		height = y + row;
	}
	sections.forEach((s, i) => { s.count = (sections[i + 1]?.from ?? nodes.length) - s.from; delete s.from; });
	return { start, nodes, sections, width, height };
}

// The same screens, shelved by what they are for instead of by how they are reached: big categories stacked top to bottom,
// their sub-groups side by side as grids. `base` is layout()'s result (it knows which screens the start reaches);
// the reached ones come first and the rest sit below `restTop` under the same categories.
// pick(id) -> [category index, group index] into cats = [{ name, groups: [{ name }] }].
export function grouped(base, cats, pick, { gx = 40, gy = 44, cols = 6, head = 120, topHead = 260, pad = 60, limit = 8400 } = {}) {
	const nodes = [], regions = [];
	let y = 0, restTop = 0, width = 0;
	for (const rest of [false, true]) {
		const mine = base.nodes.filter((n) => !!n.rest === rest);
		if (!mine.length) continue;
		if (rest) restTop = y += 600;
		const from = regions.length;
		cats.forEach((cat, ti) => {
			const subs = cat.groups.map((g, gi) => ({ name: g.name, ns: mine.filter((n) => { const [a, b] = pick(n.id); return a === ti && b === gi; }).sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id)) })).filter((s) => s.ns.length);
			if (!subs.length) return;
			const top = { level: 1, top: ti, name: cat.name, count: subs.reduce((n, s) => n + s.ns.length, 0), x: 0, y, rest };
			regions.push(top);
			y += topHead;
			let x = pad, rowH = 0;
			for (const s of subs) {
				const c = Math.min(s.ns.length, cols), w = base.nodes[0].w, bw = Math.max(c, 3) * (w + gx) - gx;
				// the map keeps each category on one row so its steps read left to right; only the gathered view wraps
				if (rest && x > pad && x + bw > limit) { y += rowH + 100; x = pad; rowH = 0; }
				let ny = y + head;
				for (let i = 0; i < s.ns.length; i += c) {
					const row = s.ns.slice(i, i + c);
					row.forEach((n, j) => nodes.push({ id: n.id, depth: n.depth, parent: null, x: x + j * (w + gx), y: ny, w, h: n.h, ...(rest && { rest: true }) }));
					ny += Math.max(...row.map((n) => n.h)) + gy;
				}
				regions.push({ level: 2, top: ti, name: s.name, count: s.ns.length, x: x - 30, y, w: bw + 60, h: ny - y, rest });
				rowH = Math.max(rowH, ny - y);
				x += bw + 140;
				width = Math.max(width, x - 140 + pad);
			}
			y += rowH + pad;
			top.h = y - top.y;
			y += 300;
		});
		for (const r of regions.slice(from)) if (r.level === 1) r.w = width;
	}
	return { start: base.start, nodes, regions, restTop, width, height: y - 300 };
}
