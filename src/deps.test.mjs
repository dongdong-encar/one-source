import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { affected } from './deps.mjs';

test('affected: only the screens a changed file can reach', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	const put = (file, text = '') => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), text));
	put('services/sell/src/pages/_app.tsx', "import 'app/styles/global.scss';");
	put('services/sell/src/styles/global.scss');
	put('services/sell/src/pages/a.tsx', "import X from 'app/components/X';\nimport { Button } from '@encarpkg/design';");
	put('services/sell/src/pages/b.tsx', 'export default () => null;');
	put('services/sell/src/components/X.tsx', "import s from './X.module.scss';");
	put('services/sell/src/components/X.module.scss', "@import 'app/assets/util.scss';");
	put('services/sell/src/assets/util.scss');
	put('services/sell/src/components/Unused.tsx');
	put('packages/design/src/entries/index.tsx', "export { Button } from 'app/components/Button';\nexport { Other } from 'app/components/Other';");
	put('packages/design/src/components/Button.tsx', "import './Button.scss';");
	put('packages/design/src/components/Button.scss', "@import './src/assets/mixin.scss';");
	put('packages/design/src/assets/mixin.scss');
	put('packages/design/src/components/Other.tsx');
	put('services/fem/src/shared/App.js', "const P = lazy(() => import('app/pages/P'));");
	put('services/fem/src/pages/P.js', "import('./Part');");
	put('services/fem/src/pages/Part.js');
	put('services/fem/src/pages/Q.js');
	const config = { services: { sell: { src: 'services/sell/src' }, fem: { src: 'services/fem/src', router: 'react-router', entry: 'shared/App.js' } } };
	const screens = [
		{ file: 'a', service: 'sell', source: 'services/sell/src/pages/a.tsx' },
		{ file: 'b', service: 'sell', source: 'services/sell/src/pages/b.tsx' },
		{ file: 'p', service: 'fem', source: 'services/fem/src/pages/P.js' },
		{ file: 'q', service: 'fem', source: 'services/fem/src/pages/Q.js' },
	];
	const hit = async (...changed) => [...(await affected(changed, screens, root, config)).keys()].sort().join();
	assert.equal(await hit('services/sell/src/components/X.tsx'), 'a');
	assert.equal(await hit('services/sell/src/assets/util.scss'), 'a', 'a stylesheet reached through @import');
	assert.equal(await hit('packages/design/src/components/Button.tsx'), 'a', 'a named import from a package');
	assert.equal(await hit('packages/design/src/assets/mixin.scss'), 'a');
	assert.equal(await hit('packages/design/src/components/Other.tsx'), '', 'an export of the package that no screen imports');
	assert.equal(await hit('services/sell/src/styles/global.scss'), 'a,b', 'what _app imports is part of every screen');
	assert.equal(await hit('services/sell/src/components/Unused.tsx', 'services/sell/src/components/X.test.tsx', 'services/buy/next.config.js', 'README.md'), '');
	assert.equal(await hit('services/sell/next.config.js'), 'a,b', 'a file that cannot be traced re-captures its whole service');
	assert.equal(await hit('services/sell/public/logo.png'), 'a,b');
	assert.equal(await hit('yarn.lock'), 'a,b,p,q');
	assert.equal(await hit('packages/design/package.json'), 'a,b,p,q');
	assert.equal(await hit('services/fem/src/pages/Part.js'), 'p', 'a lazy part of a page belongs to that page');
	assert.equal(await hit('services/fem/src/pages/Q.js'), 'q', 'pages the app file lazy-loads are not part of every screen');
	assert.equal(await hit('services/sell/src/pages/gone.tsx'), '');
	assert.equal([...(await affected([], [{ file: 'x', service: 'sell', source: 'services/sell/src/pages/gone.tsx' }], root, config)).keys()].join(), 'x', 'a screen whose page file is gone');
});

test('affected: a name imported through `export *` reaches only the file that exports it', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	const put = (file, text = '') => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), text));
	put('services/sell/src/pages/a.tsx', "import { getCar, type Car } from '@encarpkg/api';");
	put('packages/api/src/index.ts', "export * from './car';\nexport * from './review';\nexport * from './mixed';");
	put('packages/api/src/car.ts', 'export type Car = {};\nexport const getCar = () => 1;');
	put('packages/api/src/review.ts', 'export type Review = {};\nexport async function getReview() {}');
	put('packages/api/src/mixed.ts', 'export const { a, b } = make();');
	const config = { services: { sell: { src: 'services/sell/src' } } };
	const hit = async (f) => (await affected([f], [{ file: 'a', service: 'sell', source: 'services/sell/src/pages/a.tsx' }], root, config)).size;
	assert.equal(await hit('packages/api/src/car.ts'), 1);
	assert.equal(await hit('packages/api/src/review.ts'), 0);
	assert.equal(await hit('packages/api/src/mixed.ts'), 1, 'exports that cannot be read from the text count as a match');
});

import { changedNames } from './deps.mjs';
test('changedNames: the declarations that changed and what uses them; null when the change has no name', () => {
	const before = `import { http } from './http';
import { A } from './a';
// old comment
const base = '/v1';
export const getA = () => http.get(base + '/a');
export const getB = () => http.get('/b');
export type B = { id: string };
export const useB = () => getB();
`;
	const names = (after) => { const n = changedNames(before, after); return n && [...n].sort().join(); };
	assert.equal(names(before.replace('old comment', 'new comment')), '');
	assert.equal(names(before.replace("'/b'", "'/b2'")), 'getB,useB', 'useB calls getB');
	assert.equal(names(before.replace('id: string', 'id: number')), '', 'a type has no effect when the code runs');
	assert.equal(names(before.replace("'/v1'", "'/v2'")), 'base,getA', 'a private constant changes what uses it');
	assert.equal(names(before.replace("import { A } from './a';", "import { A, C } from './a';")), 'C');
	assert.equal(names(`${before}export const getC = () => 1;\n`), 'getC');
	assert.equal(names(`${before}export * from './more';\n`), "* ./more", 'a new export * changes no existing name');
	assert.equal(names(`${before}init();\n`), null);
});

test('affected: a changed export only counts for the screens that import it', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	const put = (file, text = '') => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), text));
	put('services/sell/src/pages/a.tsx', "import { getA } from '@encarpkg/api';");
	put('services/sell/src/pages/b.tsx', "import { getB } from '@encarpkg/api';");
	put('services/sell/src/pages/c.tsx', "import * as api from '@encarpkg/api';");
	put('packages/api/src/index.ts', "export * from './gateway';");
	const was = 'export const getA = () => 1;\nexport const getB = () => 2;\n';
	put('packages/api/src/gateway.ts', was.replace('2', '3'));
	const config = { services: { sell: { src: 'services/sell/src' } } };
	const screens = ['a', 'b', 'c'].map((file) => ({ file, service: 'sell', source: `services/sell/src/pages/${file}.tsx` }));
	const hit = await affected(['packages/api/src/gateway.ts'], screens, root, config, async () => was);
	assert.deepEqual([...hit], [['b', 'packages/api/src/gateway.ts (getB)'], ['c', 'packages/api/src/gateway.ts']]);
	assert.equal((await affected(['packages/api/src/gateway.ts'], screens, root, config)).size, 3, 'without the old text every screen that reaches the file');
});

test('affected: a public file counts for the screens whose code names it', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	const put = (file, text = '') => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), text));
	put('services/car/src/pages/a.tsx', "import './a.scss';");
	put('services/car/src/pages/a.scss', 'div { background: url(/images/bg_a.png); }');
	put('services/car/src/pages/b.tsx');
	put('services/car/index.html', '<script src="/js/shell.js"></script>');
	put('services/car/public/images/bg_a.png');
	put('services/car/public/js/shell.js');
	put('services/car/public/images/unknown.png');
	put('services/car/public/images/other.png');
	put('services/car/src/components/NotCaptured.tsx', "const src = '/images/other.png';");
	const config = { services: { car: { src: 'services/car/src' } } };
	const screens = ['a', 'b'].map((file) => ({ file, service: 'car', source: `services/car/src/pages/${file}.tsx` }));
	const hit = async (f) => [...(await affected([f], screens, root, config)).keys()].sort().join();
	assert.equal(await hit('services/car/public/images/bg_a.png'), 'a');
	assert.equal(await hit('services/car/public/js/shell.js'), 'a,b', 'named by the page shell');
	assert.equal(await hit('services/car/public/images/unknown.png'), 'a,b', 'named by no code: may be built at run time');
	assert.equal(await hit('services/car/public/images/other.png'), '', 'named only by code no screen reaches');
});

test('affected: declaration files (.d.ts) change no screen', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	mkdirSync(join(root, 'services/sell/src/pages'), { recursive: true });
	writeFileSync(join(root, 'services/sell/src/pages/a.tsx'), '');
	const screens = [{ file: 'a', service: 'sell', source: 'services/sell/src/pages/a.tsx' }];
	assert.equal((await affected(['services/sell/global.d.ts', 'packages/api/src/x.d.ts'], screens, root, { services: { sell: { src: 'services/sell/src' } } })).size, 0);
});

test('affected: an entry file with code of its own is followed per export', async () => {
	const root = mkdtempSync(join(tmpdir(), 'deps-'));
	const put = (file, text = '') => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), text));
	put('services/sell/src/pages/a.tsx', "import { Button } from '@encarpkg/design';");
	put('packages/design/src/entries/index.tsx', `import '../reset.scss';
import ButtonV1 from '../Button';
import ButtonV2 from '../ButtonV2';
import InputButton from '../InputButton';
import { helper } from '../helper';

const ButtonExport = Object.assign(ButtonV1, { V2: ButtonV2, run: helper });
const InputButtonExport = Object.assign(InputButton, {});

export { ButtonExport as Button, InputButtonExport as InputButton };
`);
	for (const f of ['Button', 'ButtonV2', 'InputButton', 'helper']) put(`packages/design/src/${f}.tsx`, 'export default () => null;');
	put('packages/design/src/reset.scss');
	const config = { services: { sell: { src: 'services/sell/src' } } };
	const screens = [{ file: 'a', service: 'sell', source: 'services/sell/src/pages/a.tsx' }];
	const hit = async (f) => (await affected([f], screens, root, config)).size;
	assert.equal(await hit('packages/design/src/InputButton.tsx'), 0, 'an export the screen does not import');
	assert.equal(await hit('packages/design/src/ButtonV2.tsx'), 1, 'used by the imported export');
	assert.equal(await hit('packages/design/src/helper.tsx'), 1);
	assert.equal(await hit('packages/design/src/reset.scss'), 1, 'a side-effect import counts for every export');
});
