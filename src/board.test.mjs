import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout } from './board.mjs';

const out = (...to) => ({ out: to.map((t) => (typeof t === 'string' ? { to: t, kind: 'direct' } : t)) });
const index = { a: out('b', 'c', { to: 'z', kind: 'common' }, 'gone'), b: out('d'), c: out('d'), d: out('a'), z: out(), lonely: out('a', 'kid'), kid: out(), x1: out('x2'), x2: out('x1') };
for (const [from, v] of Object.entries(index)) for (const e of v.out) if (index[e.to]) (index[e.to].in ||= []).push({ from, kind: e.kind });
const overlaps = (b) => b.nodes.some((m) => b.nodes.some((n) => m !== n && m.x < n.x + n.w && n.x < m.x + m.w && m.y < n.y + n.h && n.y < m.y + m.h));

test('columns are the fewest moves from the start', () => {
	const b = layout(index, 'a', () => 72);
	const at = Object.fromEntries(b.nodes.map((n) => [n.id, n]));
	assert.deepEqual([at.a.depth, at.b.depth, at.c.depth, at.d.depth], [0, 1, 1, 2]);
	assert.equal(at.d.parent, 'b');
	assert.equal(at.d.x, 640);
	assert.ok(!at.a.rest && !at.d.rest);
});

test('screens the start never reaches are all placed underneath, loops included', () => {
	const b = layout(index, 'a', () => 72, { groupOf: (id) => (id.startsWith('x') ? 'x' : 'other') });
	const at = Object.fromEntries(b.nodes.map((n) => [n.id, n]));
	assert.deepEqual(Object.keys(at).sort(), Object.keys(index).sort());
	const mainBottom = Math.max(...b.nodes.filter((n) => !n.rest).map((n) => n.y + n.h));
	for (const id of ['z', 'lonely', 'kid', 'x1', 'x2']) assert.ok(at[id].rest && at[id].y > mainBottom, id);
	assert.equal(at.kid.parent, 'lonely');
	assert.equal(at.x2.parent, 'x1');
	assert.deepEqual(b.sections.map((s) => [s.label, s.count]), [['other', 3], ['x', 2]]);
});

test('nothing overlaps, even when a parent is taller than its children', () => {
	const b = layout(index, 'a', (id) => (id === 'b' || id === 'lonely' ? 448 : 72));
	assert.ok(!overlaps(b));
	assert.ok(b.nodes.every((n) => n.y >= 0 && n.y + n.h <= b.height && n.x + n.w <= b.width));
});

test('no board when the start screen is not in the map', () => assert.equal(layout(index, 'nope', () => 72), null));
