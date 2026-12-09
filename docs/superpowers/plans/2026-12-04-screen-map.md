# 화면 지도 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** car·sell의 모든 화면과 화면 사이 이동을 FE 소스에서 뽑아, 카탈로그 첫 화면에 "옆으로 펼쳐지는 단 + 화면 요약" 지도로 보여 준다.

**Architecture:** `src/map.mjs`가 모노레포를 읽어 `map.json`(화면, 이동)을 쓴다. `src/build.mjs`가 그것을 읽어 기존 한 파일 카탈로그 안에 지도 보기를 더한다. 기존 상세 보기와 브랜치 비교는 그대로 둔다.

**Tech Stack:** Node 기본 모듈, 정규식, `node --test`, 확인용 `playwright-core`. 새 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-04-screen-map-design.md`

## Global Constraints

- 추측으로 선을 긋지 않는다. 읽지 못한 목적지는 `unresolved`.
- 퍼지 매칭, 임베딩, LLM이 만든 답을 쓰지 않는다.
- 모노레포는 읽기만 한다. `.env*`를 읽지 않는다. `src/probe.mjs`를 실행하지 않는다.
- 새 의존성을 넣지 않는다.
- `dist/one-source.html`(한 파일)과 `runs/<slug>/index.html` 두 경로에서 모두 동작한다.
- 커밋하지 않는다(사용자가 요청할 때만). 각 작업의 "Commit" 단계는 없다.
- 화면에 보이는 글은 한국어, 코드 주석은 영어.
- 의도한 단순화에는 `ponytail:` 주석으로 한계와 다음 단계를 적는다.

## Review Focus

1. 변수에 경로를 담았다가 다시 대입하는 코드(`let path = '/a'; path = other`)는 읽으면 안 된다 → Task 1 테스트.
2. 주석 안의 `router.push('/x')`는 이동이 아니다 → Task 1 테스트.
3. 같은 화면으로 돌아오는 이동(자기 자신, 쿼리만 변경)은 선이 아니다 → Task 1 테스트.
4. 브랜치에 `pages` 폴더나 화면 파일이 없을 때 지도 생성과 빌드가 죽지 않는다 → Task 2에서 없는 서비스 경로로 실행해 확인.
5. `map.json`이 없는 옛 run(`runs/*`에 이미 있는 3개)을 서버로 열어도 깨지지 않는다 → Task 4에서 지도 없이 빌드해 상세만 나오는지 확인.

---

### Task 1: 목적지 읽기와 경로 맞추기 (순수 함수)

**Files:**
- Create: `src/map.mjs`
- Test: `src/extract.test.mjs`

**Interfaces:**
- Produces:
  - `stripComments(code: string): string` — 줄 수를 유지한 채 주석을 공백으로 바꾼다.
  - `constsOf(code: string): Record<string, string>` — 파일 최상위의 `const NAME = '…'`과 `const NAME = { KEY: '…' }`(문자열 값만)를 `{ NAME: '…', 'NAME.KEY': '…' }`로 돌려준다. `let`·`var`, 함수 안 선언, 문자열이 아닌 값은 넣지 않는다.
  - `findNavs(code: string, consts: Record<string,string>, hosts: Record<string,string>): Array<{ line: number, raw: string, targets: Array<{ service: string|null, path: string } | null> }>` — `targets`의 `null`은 읽지 못한 목적지. `service: null`은 같은 서비스. 삼항은 원소 2개. 쿼리만 바꾸는 호출은 결과에서 뺀다.
  - `matchRoute(path: string, routes: string[]): string | null` — 물음표·해시 뒤를 버리고 끝의 `/`를 정리한 뒤, 고정 경로를 먼저 맞추고 없으면 `[x]` 구간이 있는 경로 중 정확히 하나만 맞을 때 그 경로를 돌려준다. `${…}`가 든 구간은 `[x]` 자리에만 맞는다.

- [ ] **Step 1: 실패하는 테스트 작성** (`src/extract.test.mjs`에 추가)

```js
import { constsOf, findNavs, matchRoute, stripComments } from './map.mjs';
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
});
test('findNavs skips query-only updates and commented-out code, and keeps line numbers', () => {
	assert.deepEqual(findNavs('router.replace({ query }, undefined, { shallow: true })', {}, hosts), []);
	assert.deepEqual(findNavs(`// router.push('/x')\n/* router.push('/y') */`, {}, hosts), []);
	assert.equal(findNavs(`\n\nrouter.push('/x')`, {}, hosts)[0].line, 3);
	assert.equal(stripComments('a // b\nc').split('\n').length, 2);
});
test('matchRoute prefers static pages and matches a dynamic page only when exactly one fits', () => {
	const routes = ['/', '/apply/owner', '/home/theme/[id]', '/cars/[carId]', '/cars/[carId]/report'];
	assert.equal(matchRoute('/apply/owner?x=1', routes), '/apply/owner');
	assert.equal(matchRoute('/apply/owner/', routes), '/apply/owner');
	assert.equal(matchRoute('/home/theme/${bannerId}', routes), '/home/theme/[id]');
	assert.equal(matchRoute('/home/theme/12', routes), '/home/theme/[id]');
	assert.equal(matchRoute('/apply/${nextPath}', routes), null);
	assert.equal(matchRoute('/nope', routes), null);
	assert.equal(matchRoute('/x/${a}', ['/x/[a]', '/x/[b]']), null);
});
```

- [ ] **Step 2: 실패 확인** — Run: `npm test` → Expected: `map.mjs`가 없어 FAIL.
- [ ] **Step 3: `src/map.mjs`에 네 함수 구현.** 찾는 호출은 `router.push(`, `router.replace(`, `location.href =`, `location.replace(`, `location.assign(`, `window.open(`, `<Link href=`, `<a href=`, `destination:`. 인자의 첫 식만 본다. `http`로 시작하는 글자 주소와 `tel:`·`mailto:`·`#`는 `null`이 아니라 결과에서 뺀다(화면 이동이 아님). 스크립트로 실행될 때만 Task 2의 본문이 돌도록 `process.argv[1]` 검사를 둔다(`branch.mjs`와 같은 방식).
- [ ] **Step 4: 통과 확인** — Run: `npm test` → Expected: 전부 PASS (기존 6개 + 새 4개).

---

### Task 2: 지도 만들기 (`npm run map` → `map.json`)

**Files:**
- Modify: `src/map.mjs`, `src/history.mjs`(`closure`가 이미 export되어 있음, 수정 불필요하면 건드리지 않음), `config.json`, `package.json`
- Test: `src/extract.test.mjs`

**Interfaces:**
- Consumes: Task 1의 네 함수, `closure(entry, src)` from `./history.mjs`.
- Produces: `map.json`
  ```
  { builtAt, screens: { [id]: { id, service, route, file, kind: 'page'|'other', screennames: string[], capture: string|null } },
    parts: [{ service, file }],
    edges: [{ from, to: string|null, external: string|null, kind: 'observed'|'direct'|'shared'|'common'|'external'|'unresolved', sharedBy: number, file, line, raw }],
    stats: { screens, captured, edges: { observed, direct, shared, common, external, unresolved } } }
  ```
  `id`는 `sell:/apply/owner`. `file`은 모노레포 기준 상대 경로. `external`은 `fem:/estimate` 같은 지도 밖 목적지.
- 출력 위치: `process.env.ONE_SOURCE_OUT ? \`${OUT}/map.json\` : 'data/map.json'`. 입력: `ONE_SOURCE_MONOREPO || config.monorepo`. `observed`용 캡처는 `${OUT || 'dist'}/capture.json`(없으면 건너뜀).

- [ ] **Step 1: `config.json` 수정.** `services`에 `"car": { "src": "services/car/src" }` 추가(`baseUrl` 없음: 캡처 대상 아님). 최상위에 `"hosts"` 추가. 값은 모노레포에서 실제 상수 이름을 grep으로 확인해 채운다(`sellHost`, `femHost`, `carHost`, `encarCarHost`, `process.env.NEXT_PUBLIC_…`). 이름만 읽고 `.env*`는 열지 않는다. 어느 서비스인지 이름으로 확실하지 않은 상수는 넣지 않는다. `capture.mjs`가 `baseUrl` 없는 서비스 때문에 깨지지 않는지 확인한다.
- [ ] **Step 2: 화면 판정 테스트 추가.** `routeOf(relPath)`를 export: `'apply/owner/index.tsx'` → `'/apply/owner'`, `'index.tsx'` → `'/'`, `'cars/[carId].tsx'` → `'/cars/[carId]'`, `'_app.tsx'`·`'api/x.ts'`·`'_error.tsx'` → `null`. 실패 확인 후 구현.
- [ ] **Step 3: 본문 구현.** 순서:
  1. 서비스마다 `pages/` 아래 `.ts`·`.tsx`를 모은다(테스트·스토리 제외).
  2. 각 파일의 `closure`를 구한다. 다른 페이지 파일의 closure에 들어 있는 `pages/` 파일은 `parts`로 보낸다.
  3. `404`·`500`·`sitemap`은 `kind: 'other'`.
  4. 파일별로 "이 파일을 쓰는 화면 수"를 센다. 1 → `direct`, 2~5 → `shared`, 6 이상 → `common`.
  5. closure의 각 파일에 `findNavs`를 돌린다. 상수는 그 파일의 `constsOf`와, 그 파일이 import하는 파일들의 `constsOf`를 합친다(같은 이름이 서로 다른 값으로 둘 이상 나오면 그 이름은 버린다).
  6. 목적지를 `matchRoute`로 화면에 맞춘다. 같은 서비스에서 못 맞추면 `unresolved`. 지도에 있는 다른 서비스면 그 서비스 화면에 맞추고, 지도에 없는 서비스면 `external`.
  7. 자기 자신으로 가는 이동은 버린다. `(from, to, kind)`가 같은 이동은 하나로 합치되 코드 위치는 첫 것을 쓴다.
  8. `screens/*.json`의 `route`(물음표 앞)를 `matchRoute`로 맞춰 `capture`를 채운다. `capture.json`에서 `finalUrl` 경로가 `route`와 다른 케이스는 `observed` 이동으로 더한다.
  9. `screennames`는 화면 파일과 `direct` 파일에서 `extractScreennames`로 읽는다.
- [ ] **Step 4: `package.json`에 `"map": "node src/map.mjs"` 추가.**
- [ ] **Step 5: 실행해 확인.** Run: `npm run map` → `stats`를 출력. Expected: 화면 수가 car 40 안팎, sell 150~177 사이. `ONE_SOURCE_MONOREPO=/nonexistent npm run map`은 오류 메시지 한 줄로 끝나고 기존 `data/map.json`을 덮어쓰지 않는다.
- [ ] **Step 6: 기준 14개 이동 세기.** `config.funnels`의 이웃한 화면 쌍마다 `map.json`의 이동 kind를 표로 출력하는 `--check` 옵션을 `map.mjs`에 둔다. 결과와 빠진 이유를 `docs/work-log.md` 일지에 적는다. 합격선 없음.

---

### Task 3: 독립 검증 (에이전트 1개)

**Files:** 없음(읽기만). 결과는 `docs/work-log.md`에 적는다.

- [ ] **Step 1:** 규칙을 모르는 에이전트에게 `data/map.json`에서 고른 이동 40개(`direct` 15, `shared` 10, `common` 5, `external` 5, `unresolved` 5; 고정 간격으로 추출)와 각 `file:line`을 주고, 모노레포 원본을 읽어 "이 줄에 이 목적지로 가는 이동이 실제로 있는가", "`from` 화면이 이 파일을 실제로 import하는가"만 판정하게 한다. 실행·수정·네트워크 금지.
- [ ] **Step 2:** 틀렸다고 나온 것은 직접 원본을 열어 확인한다. 실제로 틀렸으면 Task 1 테스트에 그 사례를 추가하고 규칙을 고친 뒤 다시 `npm run map`.
- [ ] **Step 3:** 표본 수, 틀린 수, 고친 내용을 작업 로그에 적는다.

---

### Task 4: 지도 보기 (`src/build.mjs`)

**Files:**
- Modify: `src/build.mjs`

**Interfaces:**
- Consumes: `map.json`(Task 2 모양). `${OUT}/map.json`을 먼저 찾고 없으면 `data/map.json`, 그것도 없으면 `null`.
- Produces: `app(...)`의 새 인자 `MAP`(`null` 가능). `MAP`이 `null`이면 지금 화면 그대로.

- [ ] **Step 1: 빌드 쪽 데이터.** `MAP.screens`마다 화면 요약에 쓸 값을 붙인다: `capture`가 있으면 기존 `screens`에서 `title`, 케이스 수, 대표 스크린샷(첫 케이스), `api`(케이스들의 합집합), 변경 케이스 수. `screennames`마다 `mpmState`·`ufmState`. 저장한 경로는 `funnels`를 화면 id에서 지도 id로 바꾸고, 이웃 쌍마다 `'ok'|'common'|'none'`을 붙인다.
- [ ] **Step 2: 페이지.** 위쪽에 `[지도] [상세]` 전환. 지도 보기 구성은 설계 문서 3절의 그림대로:
  - 통계 한 줄: "화면 N개 · 스크린샷 있는 화면 N개 · 이동 N개 중 캡처에서 확인 N, 화면 전용 코드 N, 2~5개 화면 공용 N, 공용 코드 경유 N, 확인 못 함 N".
  - 저장한 경로 버튼들.
  - 단: 첫 단은 car `/`를 맨 위에, 나머지는 서비스·경로순. 화면을 고르면 다음 단에 `observed`·`direct`·`shared` 목적지, 접힌 "공용 코드 경유 (N)", `external` 끝점, "확인 못 함 N곳"(펼치면 `파일:줄`과 원문).
  - 화면 요약: 경로, 페이지 파일, 스크린샷(있으면), screenname별 MPM·UFM, API(캡처 기준; 없으면 "아직 캡처하지 않은 화면"), 들어오는·나가는 이동과 코드 위치, `[상세 열기]`.
  - 검색: 경로·screenname·파일 이름의 부분 일치(대소문자 무시). 아래에 "pages 폴더 안의 부품 파일 N개"를 접어서.
  - 주소 `#map=<id>|<id>|…`로 고른 화면들을 담고, 열 때 복원. 기존 `#<screen>--<case>` 주소는 상세로 간다.
  - 상세의 화면 제목 옆에 "지도에서 보기".
  - "변경" 배지: 변경 케이스가 있는 화면에.
- [ ] **Step 3: 모양.** 기존 CSS 변수와 글꼴을 그대로 쓴다. 단은 가로 스크롤, 화면 요약은 오른쪽 고정 폭. 좁은 화면에서는 요약이 아래로 내려간다. 표시 기호는 ●(스크린샷 있음)·○(없음)·↗(다른 서비스)와 글자 설명을 함께 둔다. 키보드로 단 안의 항목에 초점이 가고 Enter로 고를 수 있다.
- [ ] **Step 4: 확인.** Run: `npm run build && npm run single`. 스크래치패드의 Playwright 스크립트로 `dist/index.html`을 열어: (a) 저장한 경로 3개를 눌러 단이 경로 길이만큼 펼쳐지는지, (b) `sell:/apply/owner`를 골라 요약에 screenname·MPM·API가 나오는지, (c) 캡처 없는 화면을 골라 "아직 캡처하지 않은 화면"이 나오는지, (d) `[상세 열기]` → 상세, "지도에서 보기" → 지도, (e) 주소를 복사해 새로 열면 같은 상태인지, (f) 폭 390에서 가로로 넘치지 않는지. 각 단계 스크린샷을 눈으로 확인한다. 콘솔 오류 0.
- [ ] **Step 5: 지도 없는 빌드.** `data/map.json`을 잠시 다른 이름으로 바꾸고 빌드 → 지금과 같은 상세 화면만 나오고 오류가 없는지 확인 후 되돌린다.

---

### Task 5: 브랜치 모드 연결과 문서

**Files:**
- Modify: `src/branch.mjs`, `docs/work-log.md`, `docs/observations-2026-12-03.md`

- [ ] **Step 1:** `branch.mjs`에서 캡처 뒤, 카탈로그 생성 앞에 `node src/map.mjs`를 같은 `env`로 실행한다(`STEP 지도 만드는 중`). 실패해도 카탈로그는 만든다(지도 없이).
- [ ] **Step 2:** 서버를 띄우지 않고 확인: `ONE_SOURCE_OUT=runs/master ONE_SOURCE_MONOREPO=../one-source-work/master ONE_SOURCE_BASELINE=runs/master ONE_SOURCE_LABEL=master`로 `node src/map.mjs && node src/build.mjs` → `runs/master/index.html`에 지도가 나오는지 Playwright로 확인.
- [ ] **Step 3:** `docs/work-log.md`: 결정(D20~), 명령 표에 `npm run map`, 확인 범위, 오픈 전 판단 항목(지도의 정확도 한계), 일지. `docs/observations-2026-12-03.md`: `pages/` 안의 부품 파일이 주소로 노출되는 건.
