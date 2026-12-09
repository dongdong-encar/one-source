import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileMocks, findMock } from './browser.mjs';

test('a key with a query wins over the plain key when the request carries that value', () => {
	const m = compileMocks({ 'GET /list/mobile': { body: 'plain' }, 'GET /list/mobile?q=AdType.A': { body: 'ad' }, 'GET /item/*': { body: 'item' } });
	assert.equal(findMock(m, 'GET', '/search/list/mobile', '?q=(And.AdType.A.)&sr=x').body, 'ad');
	assert.equal(findMock(m, 'GET', '/search/list/mobile', '?q=(And.Hidden.N.)').body, 'plain');
	assert.equal(findMock(m, 'GET', '/search/list/mobile').body, 'plain');
	assert.equal(findMock(m, 'GET', '/api/item/12').body, 'item');
	assert.equal(findMock(m, 'POST', '/api/item/12'), undefined);
});
