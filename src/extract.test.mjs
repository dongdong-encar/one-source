import assert from 'node:assert/strict';
import test from 'node:test';
import { compileMocks, findMock } from './browser.mjs';
import { extractScreennames } from './extract.mjs';

test('extractScreennames finds object, JSX attribute and prop-object forms once each', () => {
	const src = `
		dataTalkView: { screenname: '비교견적플러스신청_금액입력' },
		dataTalkViewSingle: { screenname: "비교견적신청_차량정보", eventnamegroup: '정보저장확인' },
		<div data-enlog-dt-screenname="비교견적_신청완료" />
		Layer.confirm({ 'data-enlog-dt-screenname': '로그인계정에연결' });
		dataTalkView: { screenname: '비교견적플러스신청_금액입력' },
	`;
	assert.deepEqual(extractScreennames(src), ['비교견적플러스신청_금액입력', '비교견적신청_차량정보', '비교견적_신청완료', '로그인계정에연결']);
});

test('mock keys match method and path suffix, * is one segment', () => {
	const mocks = compileMocks({ 'GET /estimate/*/registration-possibility': { body: true }, 'GET /site': { body: {} } });
	assert.deepEqual(findMock(mocks, 'GET', '/api/estimate/123/registration-possibility'), { body: true });
	assert.equal(findMock(mocks, 'PUT', '/estimate/123/registration-possibility'), undefined);
	assert.equal(findMock(mocks, 'GET', '/estimate/1/2/registration-possibility'), undefined);
	assert.equal(findMock(mocks, 'GET', '/site/extra'), undefined);
});

import { search } from './search.mjs';

test('search is exact: every word must appear, glossary terms expand, nothing fuzzy', () => {
	const docs = [
		{ id: 'a', text: '비교견적플러스신청_견적첨부 차량번호 불일치 모달' },
		{ id: 'b', text: 'MPM-08 5.3 믿고+ AI 심사 통과 시 인스턴트오퍼' },
		{ id: 'c', text: '셀프 신청 완료' },
	];
	const glossary = [
		{ term: '믿고+', aliases: ['플러스'], match: ['플러스신청'] },
		{ term: '플신인', aliases: [], match: ['믿고+ AI 심사 통과 시 인스턴트오퍼'] },
	];
	const ids = (q) => search(docs, glossary, q).hits.map((h) => h.doc.id);
	assert.deepEqual(ids('차량번호 불일치'), ['a']);
	assert.deepEqual(ids('믿고+'), ['a', 'b']); // alias-expanded to 플러스신청
	assert.deepEqual(ids('플신인'), ['b']); // abbreviation absent from the text, found through the glossary
	assert.deepEqual(ids('믿고+ 셀프'), []); // AND, not OR
	assert.deepEqual(ids('차량번오'), []); // typo finds nothing rather than a guess
	assert.deepEqual(ids('  '), []);
	// Latin needles need a boundary; spaces inside a phrase are optional; title matches sort first
	const more = [{ id: 'x', title: '부록', text: 'GET /registration-possibility 호출, IO-10 참고' }, { id: 'y', title: 'IO-1 인스턴트 오퍼', text: 'IO-1 인스턴트 오퍼 정책' }, { id: 'z', title: '탁송', text: '탁송은 IO-1 대상' }];
	const ids2 = (q) => search(more, glossary, q).hits.map((h) => h.doc.id);
	assert.deepEqual(ids2('IO'), ['y', 'x', 'z']); // the IO in IO-10 counts, the io in registration does not
	assert.deepEqual(ids2('IO-1'), ['y', 'z']);
	assert.deepEqual(ids2('인스턴트오퍼'), ['y']);
	assert.deepEqual(ids2('탁송 io-1'), ['z']);
});

import { parseMapping, parseSections, toHtml } from './mpm.mjs';

test('MPM parsing: mapping rows link screennames to sections, sections take the anchor right before their heading', () => {
	const anchor = (n) => `<p><ac:structured-macro ac:name="anchor" ac:schema-version="1"><ac:parameter ac:name="">${n}</ac:parameter></ac:structured-macro></p>`;
	const page = `<h2>1. 개요</h2><p>첫 <strong>문단</strong>입니다.</p>${anchor('p-08-5-3')}<p><strong>제6조 제3항</strong></p>${anchor('s-08-06')}<h3>5.3 믿고+ (a.k.a. 플신인)</h3><p>OP20-31816 반영 &middot; 2026-10-20 배포</p><h4>진입 조건</h4><p>VALID</p>`;
	assert.deepEqual(parseSections(page, '9'), [
		{ level: 2, heading: '1. 개요', url: 'https://encar.atlassian.net/wiki/spaces/C2X/pages/9', text: '첫 문단입니다.', html: '<p>첫 <strong>문단</strong>입니다.</p>' },
		{ level: 3, heading: '5.3 믿고+ (a.k.a. 플신인)', url: 'https://encar.atlassian.net/wiki/spaces/C2X/pages/9#s-08-06', text: 'OP20-31816 반영 · 2026-10-20 배포', html: '<p>OP20-31816 반영 &middot; 2026-10-20 배포</p>' },
		{ level: 4, heading: '진입 조건', url: 'https://encar.atlassian.net/wiki/spaces/C2X/pages/9#s-08-06', text: 'VALID', html: '<p>VALID</p>' },
	]);

	const table = `<table><tbody><tr><th>단계</th><th>화면</th></tr><tr><td rowspan="2">1</td><td><p><code>화면A</code><br /><em>1~3</em></p></td><td><p><ac:link ac:anchor="s-08-06"><ri:page ri:content-title="제7편 &middot; MPM-08" ri:version-at-save="6" /><ac:link-body>MPM-08 5.3 믿고+</ac:link-body></ac:link></p></td></tr><tr><td><p><code>화면B</code></p></td><td><p><em>대응 절 없음</em></p></td></tr></tbody></table>`;
	assert.deepEqual(parseMapping(table, { '제7편 · MPM-08': '9' }), {
		화면A: { displayOrder: '1~3', sections: [{ mpm: 'MPM-08', title: '5.3 믿고+', url: 'https://encar.atlassian.net/wiki/spaces/C2X/pages/9#s-08-06' }] },
		화면B: { displayOrder: '', sections: [] },
	});
	assert.throws(() => parseMapping(table, {}), /unknown page/);
});

test('toHtml keeps structure and drops everything else', () => {
	const out = toHtml('<p onclick="x()">a <strong>b</strong></p><script>alert(1)</script><table data-layout="wide"><tr><td colspan="2" style="x"><a href="javascript:1">c</a></td></tr></table><ac:structured-macro ac:name="panel"><ac:parameter ac:name="bgColor">panel_c1</ac:parameter><ac:rich-text-body><ul><li>d &lt;e&gt;</li></ul></ac:rich-text-body></ac:structured-macro><ac:plain-text-body><![CDATA[1 < 2 <img src=x onerror=y>]]></ac:plain-text-body>');
	assert.equal(out, '<p>a <strong>b</strong></p> alert(1) <table><tr><td colspan="2"> c </td></tr></table> <ul><li>d &lt;e&gt;</li></ul> 1 &lt; 2 &lt;img src=x onerror=y&gt;');
});

test('parseLog groups commit lines with their files and ticket keys', async () => {
	const { parseLog } = await import('./history.mjs');
	assert.deepEqual(parseLog('\x1eabc\x1f2026-07-07\x1f(feat) #PL-1@PUB-2 문구 수정\n\na.tsx\nb.ts\n\x1edef\x1f2026-07-01\x1f오타\n\na.tsx\n'), [
		{ hash: 'abc', date: '2026-07-07', subject: '(feat) #PL-1@PUB-2 문구 수정', keys: ['PL-1', 'PUB-2'], files: ['a.tsx', 'b.ts'] },
		{ hash: 'def', date: '2026-07-01', subject: '오타', keys: [], files: ['a.tsx'] },
	]);
});

import { constsOf, findNavs, matchRoute, routeOf, stripComments } from './map.mjs';
const hosts = { sellHost: 'sell', femHost: 'fem' };
const targets = (code, consts = {}) => findNavs(code, consts, hosts).flatMap((n) => n.targets);

test('findNavs reads literal, template, pathname and host-constant destinations', () => {
	assert.deepEqual(targets(`router.push('/apply/owner')`), [{ service: null, path: '/apply/owner' }]);
	assert.deepEqual(targets('router.replace(`/apply/mileage?${qs}`)'), [{ service: null, path: '/apply/mileage' }]);
	assert.deepEqual(targets(`router.push({\n pathname: '/apply/picture',\n query })`), [{ service: null, path: '/apply/picture' }]);
	assert.deepEqual(targets('location.href = `${sellHost}/apply/owner?${q}`'), [{ service: 'sell', path: '/apply/owner' }]);
	assert.deepEqual(targets(`<Link href="/event/policy">`), [{ service: null, path: '/event/policy' }]);
	assert.deepEqual(targets(`return { redirect: { destination: '/apply/owner', permanent: false } }`), [{ service: null, path: '/apply/owner' }]);
});
test('findNavs reads fixed constants and two-way ternaries, and nothing else', () => {
	const consts = constsOf(`export const ROUTES_PLUS = { PRICE: '/apply/plus/price' };\nconst HOME = '/';\nlet moving = '/a';`);
	assert.deepEqual(consts, { 'ROUTES_PLUS.PRICE': '/apply/plus/price', HOME: '/' });
	assert.deepEqual(targets('router.push(ROUTES_PLUS.PRICE)', consts), [{ service: null, path: '/apply/plus/price' }]);
	assert.deepEqual(targets(`router.push(ok ? '/a' : '/b')`), [{ service: null, path: '/a' }, { service: null, path: '/b' }]);
	assert.deepEqual(targets(`router.push(ok ? '/a' : next)`), [{ service: null, path: '/a' }, null]);
	assert.deepEqual(targets('router.push(moving)', consts), [null]);
	assert.deepEqual(targets('router.push(getUrl(id))'), [null]);
	assert.deepEqual(targets('location.href = `${unknownHost}/x`'), [null]);
	// a literal glued to something else is only a whole path when the query has already started
	assert.deepEqual(targets(`router.push('/apply/' + id)`), [null]);
	assert.deepEqual(targets(`router.push('/apply/owner?' + qs)`), [{ service: null, path: '/apply/owner' }]);
});
test('findNavs skips query-only updates, commented-out code and non-screen links, and keeps line numbers', () => {
	assert.deepEqual(findNavs('router.replace({ query }, undefined, { shallow: true })', {}, hosts), []);
	assert.deepEqual(findNavs(`// router.push('/x')\n/* router.push('/y') */`, {}, hosts), []);
	assert.deepEqual(findNavs(`location.href = 'tel:15990000'; window.open('https://example.com')`, {}, hosts), []);
	assert.equal(findNavs(`\n\nrouter.push('/x')`, {}, hosts)[0].line, 3);
	assert.equal(stripComments('a // b\nc').split('\n').length, 2);
	assert.equal(stripComments(`x = 'http://a' // b`).trim(), `x = 'http://a'`);
});
test('matchRoute prefers static pages and matches a dynamic page only when exactly one fits', () => {
	const routes = ['/', '/apply/owner', '/home/theme/[id]', '/cars/[carId]', '/cars/[carId]/report'];
	assert.equal(matchRoute('/apply/owner?x=1', routes), '/apply/owner');
	assert.equal(matchRoute('/apply/owner/', routes), '/apply/owner');
	assert.equal(matchRoute('/home/theme/${bannerId}', routes), '/home/theme/[id]');
	assert.equal(matchRoute('/home/theme/12', routes), '/home/theme/[id]');
	assert.equal(matchRoute('/apply/${nextPath}', routes), null);
	assert.equal(matchRoute('/apply/owner${query}', routes), null);
	assert.equal(matchRoute('/nope', routes), null);
	assert.equal(matchRoute('/x/${a}', ['/x/[a]', '/x/[b]']), null);
	assert.equal(matchRoute('/', routes), '/');
});
test('routeOf turns a pages file into its address and drops non-pages', () => {
	assert.equal(routeOf('apply/owner/index.tsx'), '/apply/owner');
	assert.equal(routeOf('index.tsx'), '/');
	assert.equal(routeOf('cars/[carId].tsx'), '/cars/[carId]');
	for (const f of ['_app.tsx', '_document.tsx', '_error.tsx', 'api/x.ts', 'apply/a.test.tsx']) assert.equal(routeOf(f), null);
});
test('findNavs fills fixed constants into templates and expands a literal ternary inside one', () => {
	const consts = constsOf(`const ROUTES = {\n\tDELIVERY: '/apply/plus/instant/car-delivery',\n\tNESTED: { A: '/no' },\n};\nexport { ROUTES };`);
	assert.deepEqual(consts, { 'ROUTES.DELIVERY': '/apply/plus/instant/car-delivery' });
	assert.deepEqual(targets('router.push({ pathname: `${ROUTES.DELIVERY}`, query: { a } })', consts), [{ service: null, path: '/apply/plus/instant/car-delivery' }]);
	assert.deepEqual(targets("router.push({ pathname: `/apply/${has ? 'advantage' : 'option-select'}`, query })"), [{ service: null, path: '/apply/advantage' }, { service: null, path: '/apply/option-select' }]);
	assert.deepEqual(targets("router.push(`/apply/${has ? a : 'x'}`)"), [{ service: null, path: '/apply/${has ? a : \'x\'}' }]);
	assert.deepEqual(targets(`router.replace({ pathname: 'apply/market-price', query })`), [null]);
});
test('findNavs follows push/replace taken out of useRouter(), and only then', () => {
	assert.deepEqual(targets(`const { push, back } = useRouter();\npush('/apply/owner');`), [{ service: null, path: '/apply/owner' }]);
	assert.deepEqual(targets(`const list = [];\nlist.push('/apply/owner');\npush('/x');`), []);
});
test('findNavs: findings of the independent audit (2026-12-04)', () => {
	const h2 = { ...hosts, 'process.env.NEXT_PUBLIC_ENCAR_FEM_CAR': 'car', ENCAR_FEM: 'fem' };
	const t = (code, consts = {}) => findNavs(code, consts, h2).flatMap((n) => n.targets);
	// a path that is only a variable is not a known path, even when the service is known
	assert.deepEqual(t('location.href = `${ENCAR_FEM}/${targetPath}`'), [{ service: 'fem', path: null }]);
	// a module constant may itself be a template that starts with a service address
	const consts = constsOf('const encarCarHost = `${process.env.NEXT_PUBLIC_ENCAR_FEM_CAR}/cloned?tab=sell`;');
	assert.deepEqual(t('window.location.replace(encarCarHost);', consts), [{ service: 'car', path: '/cloned' }]);
	// a template nested in the query does not end the outer template
	assert.deepEqual(t('<a href={`${ENCAR_FEM}/cars/detail/${carId}?x=${a ? `b=${c}` : \'\'}`} target="_blank">'), [{ service: 'fem', path: '/cars/detail/${carId}' }]);
	assert.equal(stripComments('a = `${x ? `http://y` : 1}`; // c').trim(), 'a = `${x ? `http://y` : 1}`;');
});

import { routeTags } from './map.mjs';
test('routeTags reads react-router <Route> paths and components', () => {
	const code = `
		<Switch>
			<Route path={url} exact component={IntroPage} />
			<Route
				path={\`\${url}/guide/:type?\`}
				component={GuidePage}
			/>
			<Route path="/estimate/pro/:id(\\\\d+)" render={(props) => (<ProPage {...props} />)} />
			<Route path={\`\${match.path}/list\`} render={() => <RedirectPage to={\`\${url}/x\`} />} />
			<Route path={[\`\${url}/a\`, '/b']} component={Both} />
			<Route path={somewhere} component={Unknown} />
			<Route component={NotFound} />
		</Switch>`;
	assert.deepEqual(routeTags(code).map(({ line, ...r }) => r), [
		{ paths: [{ rel: '' }], component: 'IntroPage' },
		{ paths: [{ rel: '/guide' }, { rel: '/guide/[type]' }], component: 'GuidePage' },
		{ paths: [{ abs: '/estimate/pro/[id]' }], component: 'ProPage' },
		{ paths: [{ rel: '/list' }], component: 'RedirectPage' },
		{ paths: [{ rel: '/a' }, { abs: '/b' }], component: 'Both' },
		{ paths: [null], component: 'Unknown' },
	]);
});
test('findNavs reads react-router moves', () => {
	assert.deepEqual(targets("history.push('/estimate/guide')"), [{ service: null, path: '/estimate/guide' }]);
	assert.deepEqual(targets("props.history.replace({ pathname: '/my', search })"), [{ service: null, path: '/my' }]);
	assert.deepEqual(targets('<Link className="a" to="/policy/terms">'), [{ service: null, path: '/policy/terms' }]);
	assert.deepEqual(targets('<Redirect to={`/cars/detail/${id}`} />'), [{ service: null, path: '/cars/detail/${id}' }]);
	assert.deepEqual(targets("const { push } = useHistory();\npush('/a');\nname.replace('/b', '');"), [{ service: null, path: '/a' }]);
	assert.deepEqual(targets('history.push(`${url}/next`)'), [null]);
});
test('routeTags: routes nested in a render are below that route, and are found through component={() => <X />}', () => {
	const code = `
		<Route path={\`\${url}/id\`} render={({ match }) => (
			<Provider><Switch>
				<Route path={\`\${match.path}/list\`} exact component={() => <ListPage />} />
				<Route path={\`\${url}/other\`} component={Other} />
			</Switch></Provider>
		)} />`;
	assert.deepEqual(routeTags(code).map(({ line, ...r }) => r), [
		{ paths: [{ rel: '/id' }], component: null, section: true },
		{ paths: [{ rel: '/list', below: 0 }], component: 'ListPage' },
		{ paths: [{ rel: '/other' }], component: 'Other' },
	]);
});

import { barrelOf } from './history.mjs';
test('barrelOf: a file that only re-exports says which file each name comes from; any other file is not a barrel', () => {
	const barrel = `// pages
import lazyload from 'app/libs/lazyload';
export { default as InspectPage } from './contract/InspectPage';
export { RedirectPage, Other as Renamed } from './common';
export * from './more';
export const LazyPage = lazyload(() => import('./LazyPage'));
`;
	assert.deepEqual(barrelOf(barrel), { names: { InspectPage: ['./contract/InspectPage', 'default'], RedirectPage: ['./common', 'RedirectPage'], Renamed: ['./common', 'Other'] }, stars: ['./more'], always: ['app/libs/lazyload'] });
	assert.equal(barrelOf(`export { default } from './X';\nexport const a = 1;`), null);
	assert.equal(barrelOf(`import A from './A';\nexport default function B() { return <A />; }`), null);
});

test('barrelOf: import-then-export lists, namespace exports and one-line types are still an index', () => {
	const code = `/// <reference path="../x.d.ts" />
import '../assets/reset.scss';
import Button, { useButton } from '../Button';
import { Icon as I } from '../Icon';
import { AxiosResponse } from 'axios';
export * as apiUser from './api-user';
export type Unwrap<T> = T extends AxiosResponse<infer U> ? U : never;
export { Button, useButton, I as Icon };
`;
	assert.deepEqual(barrelOf(code), { names: { apiUser: ['./api-user', 'default'], Button: ['../Button', 'default'], useButton: ['../Button', 'useButton'], Icon: ['../Icon', 'Icon'] }, stars: [], always: ['axios', '../assets/reset.scss'] });
	assert.equal(barrelOf(`const a = 1;\nexport { a };`), null);
});

import { infoOf } from './history.mjs';
test('infoOf: a namespace import used only as api.name asks for those names', () => {
	const names = (code) => infoOf(code).always[0].names;
	assert.deepEqual(names("import * as api from 'app/api';\nexport const a = () => api.getA('/api/x');\nconst b = api.getB;"), ['getA', 'getB']);
	assert.equal(names("import * as api from 'app/api';\nexport const a = () => run(api);"), null);
	assert.equal(names("import * as api from 'app/api';\nconst { getA } = api;\nexport const a = api.getB;"), null);
});
