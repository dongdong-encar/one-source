# 캡처하면서 드러난 관찰 사항 (2026-12-03)

원소스 카탈로그를 만들며 sell 신청 퍼널 3개(믿고 신청, 믿고+ 신청, 인스턴트오퍼) 17화면 182케이스를 캡처하는 동안 발견한 것들입니다.

- **버그인지 의도인지는 판단하지 않았습니다.** FE·기획 확인이 필요한 후보 목록입니다.
- 코드 위치는 `frontencar-mobile/services/sell/src/` 기준이고, 작업 폴더(브랜치 `feature/PL-17030-epic`) 상태입니다. master와 다를 수 있습니다.
- 응답은 손으로 쓴 가짜 응답입니다. 실제 서버가 주지 않는 응답 조합에서만 생기는 현상이 섞여 있을 수 있습니다.
- 사내 전용 문서입니다.

**확인 방법 표기**

| 표기 | 뜻 |
|---|---|
| 코드 | 해당 줄을 직접 읽어 확인 |
| 화면 | 캡처한 스크린샷에서 확인. 카탈로그의 케이스 이름을 함께 적음 |
| 지표 | 캡처 때 실제 전송된 지표에서 확인 |
| 보고 | 캡처를 맡은 보조 에이전트의 보고. 다시 확인하지 않음 |
| 이전 | 앞선 세션의 캡처에서 확인. 코드 위치를 남기지 않음 |

총 48건: 사용자에게 보이는 동작 26건, 지표 15건, 문구·표기 4건, 코드 정리 3건.

---

## 1. 사용자에게 보이는 동작 (26건)

### 여러 화면 공통

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 1 | "이미 신청 완료" 얼럿의 상담 센터 표시 문구는 070-7467-1900인데 링크는 `tel:07074671980`. 소유자명 확인 안내 레이어는 `tel:07074671900` | `hooks/apply/useApply.tsx:296`, `components/auto-begins/LayerGuideOwnerName/LayerGuideOwnerName.tsx:67` | 코드 |
| 2 | 헤더 제목의 `font-family: Pretendard`에 대체 글꼴이 없어, 웹폰트가 실패하면 명조 계열로 표시됨 | 공통 헤더 | 이전 |

### 믿고 신청 · 소유자명 입력 (`/apply/owner`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 3 | `temporaryId` 없이 들어오면 공통 오류 화면에 사유 문구 줄이 없음. 조회 실패 때는 "신청정보 조회에 실패하였습니다." 줄이 있음 | 케이스 `오류 화면 · 잘못된 접근` | 화면 |

### 믿고 신청 · 차량정보 확인 중 (`/apply/auto-begins`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 4 | 오류가 나면 로딩 영역이 사라져, 얼럿·레이어 뒤에 뒤로가기 버튼만 있는 빈 화면이 남음 | `components/auto-begins/AutoBeginsLoading/AutoBeginsLoading.tsx:19` | 코드, 화면 |
| 5 | 위 빈 화면의 뒤로가기 버튼에 "차량정보를 불러오는 중입니다. 계속 불러올까요?" 확인창이 그대로 연결돼 있음 | 같은 화면 | 보고 |
| 6 | 차량 코드 조회 실패만 오류 상태를 세팅하지 않아, 다른 오류와 달리 얼럿 뒤에 로딩 문구가 남음 | `pages/apply/auto-begins/index.tsx:251-257`, 케이스 `얼럿 · 차량 정보 조회 실패` | 코드, 화면 |
| 7 | "국토부 서버가 원활하지 않아…" 레이어가 결과 없음, API 오류, 클라이언트 예외에 모두 같은 문구로 쓰임 | `components/ts/LayerTsError/LayerTsError.tsx:51-55` | 코드(문구), 보고(원인 분기) |

### 믿고 신청 · 차량정보 (`/apply/self-info-all`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 8 | 색상 저장이 실패하면 "에러가 발생하였습니다." 얼럿과 "검정색 저장되었어요." 토스트가 함께 뜸 | `pages/apply/self-info-all/index.tsx:327-328`, 케이스 `얼럿 · 저장 실패` | 코드, 화면 |
| 9 | "신청하기"에서 저장이 500이어도 얼럿이 뜬 채 다음 화면(`/apply/info-add-input`)으로 넘어감. 거래 지역·차량 상태 이동도 같은 구조 | `:521-531`, `:349-351`, `:458-459` | 코드, 보고(이동 확인은 신청하기만) |
| 10 | "등록한 사진으로 주행거리를 불러왔어요." 토스트가 뜨지만 주행거리 입력란은 비어 있음 | 케이스 `토스트 · 등록한 사진으로 주행거리를 불러왔어요` | 화면 |
| 11 | 색상 "직접입력" 버튼을 눌러도 지표만 나가고 화면 변화가 없음 | `:332-339` | 코드 |
| 12 | 세부 색상만 저장된 경우 "직접입력"은 선택 표시되지만 입력란은 보이지 않음 | 케이스 `색상 · 세부 색상만 저장됨` | 화면 |

### 믿고 신청 · 사진 등록 (`/apply/picture`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 13 | 신청정보 조회가 실패하면 오류 화면이나 얼럿 없이 로딩이 계속됨. 차량정보 화면은 오류 화면을 보여줌 | `pages/apply/picture/index.tsx:18`, 케이스 `신청정보 조회 실패 · 로딩 유지` | 화면 |
| 14 | 사진 조회 실패 얼럿이 소개 바텀시트 뒤에 가려짐. 얼럿을 닫아도 사진 영역은 로딩 상태로 남음 | `containers/apply/PictureUploadContainer.tsx:45, 73` | 보고 |
| 15 | 주행거리·차량번호가 모두 불일치하면 모달 두 개가 겹쳐 뜨고 차량번호 모달만 위에 보임 | `components/picture/ButtonArea/ButtonArea.tsx:210-248`, 케이스 `모달 · 주행거리와 차량번호 모두 불일치` | 코드, 화면 |

### 믿고 신청 · 신청자 정보 (`/apply/phone-verification`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 16 | 인증번호 요청 API가 실패하면 얼럿도 문구도 없이 무반응 (try/catch 없음) | `pages/apply/phone-verification/index.tsx:345`, 케이스 `인증번호 요청 실패` | 코드, 화면 |
| 17 | 신청 완료 API가 400·401 외(예: 500)로 실패하면 무반응 | `:221-262`, 케이스 `신청 완료 서버 오류` | 화면 |
| 18 | "인증번호가 재발급 되었습니다." 얼럿이 인증번호 바텀시트 뒤에 어둡게 깔림 | `:405-408`, 케이스 `얼럿 · 인증번호 재발급` | 화면 |
| 19 | 인증 완료 토스트 문구가 "수정이 완료되었습니다."이고 하단 "확인" 버튼 위에 겹쳐 나옴 | `:385`, 케이스 `토스트 · 번호 인증 완료` | 코드, 화면 |
| 20 | 횟수 초과(40041/41072) 때 모달 안의 "신청 횟수가 초과되었습니다" 문구 분기는 화면에 나오지 않음. 실제로는 다른 모달이 뜸 | `:236-246`, `:675-682` | 코드 |

### 믿고 신청 · 신청 완료 (`/apply/complete`)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 21 | 비회원 신청 건을 비로그인으로 열면 로딩에서 멈춤 | `hooks/apply/useApply.ts:220-246`, 케이스 `로딩에서 멈춤 · 비회원 신청 건…` | 화면 |
| 22 | 신청정보 조회가 실패하면 로딩에서 멈춤 | `pages/apply/complete/index.tsx:186`, 케이스 `로딩에서 멈춤 · 신청정보 조회 실패` | 화면 |

### 믿고+ 신청 · 인스턴트오퍼

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 23 | 믿고+ 차량정보: 얼럿이 유의사항 바텀시트에 가려짐 | `/apply/plus/info-all` | 이전 |
| 24 | 탁송 예약 정보: 은행 목록 조회 실패 토스트가 글자 없는 빈 상자로 뜸. 법인 여부 조회 실패 때는 토스트가 뜨지 않음 | `/apply/plus/instant/car-delivery`, `/apply/plus/instant/info-all` | 이전 |
| 25 | 방문 일시 선택: 가능한 날짜가 없거나 조회가 실패해도 "확인" 버튼이 활성 | `/apply/plus/instant/visit-date` | 이전 |
| 26 | 탁송 주소 검색: 검색이 실패해도 오류 안내가 없음 | `/apply/plus/instant/address` | 이전 |

---

## 2. 지표 (15건)

| # | 화면 | 내용 | 위치 | 확인 |
|---|---|---|---|---|
| 27 | 차량정보 확인 중 | "차량정보확인불가" 노출 지표의 screenname이 `비교견적신청_소유자확인`. 같은 파일의 다른 지표는 모두 `비교견적신청_정보확인중` | `pages/apply/auto-begins/index.tsx:504` | 코드, 지표 |
| 28 | 차량정보 확인 중 | 트럭이 아닌 코드 매칭 실패 확인창의 eventnamegroup이 `차량정보를불러올수없어요_트럭` | `:549` | 코드 |
| 29 | 차량정보 확인 중 | 소유자 불일치 4종과 차량정보확인불가는 `dataTalkView`, 나머지 오류는 `dataTalkViewSingle` | `:421-661` | 보고 |
| 30 | 신청자 정보 | 인증번호 바텀시트에 `data-enlog-dt-screenname="비교견적_신청완료"` | `pages/apply/phone-verification/index.tsx:633` | 코드 |
| 31 | 신청자 정보 | "이미 진행 중" 모달의 `data-enlog-dt-eventnamegroup="비교견적진행중"`이 실제 DOM에 없음 | `:672` | 보고 |
| 32 | 신청자 정보·신청 완료 | 파라미터 키 대소문자가 다름: 화면 조회는 `estimateid`, 같은 화면의 다른 지표와 신청 완료 화면은 `estimateId` | `:443`, `:351`, `pages/apply/complete/index.tsx:86` | 코드 |
| 33 | 신청 완료 | 소유주 인증 조회 실패 얼럿이 뜬 경우에도 화면 조회 지표와 braze `es_complete`가 전송됨 | `pages/apply/complete/index.tsx:78-150`, `:163-184` | 보고 |
| 34 | 사진 등록 | 주행거리 모달과 차량번호 모달 모두 `eventnamegroup="차량번호상이"`. 주행거리 모달은 view 지표가 없음 | `components/picture/ButtonArea/ButtonArea.tsx:327`, `:210-236` | 코드 |
| 35 | 사진 등록 | `비교견적셀프안내` view가 진입 때 한 번, 소개 바텀시트를 닫을 때 한 번 더 전송됨 | `packages/design/.../EstimateIntroLayer.tsx:167`, `useEstimateIntroLayer.tsx:28-39` | 보고 |
| 36 | 사진 등록 | 촬영 안내 바텀시트를 한 번 열 때 `사진사진TIP`과 `차량사진안내` view가 모두 전송됨 | `components/picture/Intro/Intro.tsx:17`, `components/picture/ImageExplainBottomSheet/ImageExplainBottomSheet.tsx:38` | 보고 |
| 37 | 사진 등록 | `사진등록종료`, `업로드 실패` 등 `dataTalkViewSingle`에 screenname이 없고 eventnamegroup만 있음 | `pages/apply/picture/index.tsx:33-37`, `ButtonArea.tsx:260-264`, `:286-290` | 코드 |
| 38 | 믿고+ 차량정보 | 유의사항 바텀시트의 screenname이 `비교견적인스턴트오퍼_신청` | `/apply/plus/info-all` | 이전 |
| 39 | 믿고+ 차량정보 | 저장이 실패해도 외장색상 지표가 전송됨 | `/apply/plus/info-all` | 이전 |
| 40 | 믿고+ 견적가 입력 | 지표 파라미터 `price`가 `"undefined,undefined"`로 나가는 경우가 있음 | `/apply/plus/price` | 이전 |
| 41 | 즉시 판매 제안·탁송 예약 정보 | 화면 조회 지표가 2회 전송됨. 개발 모드에서만 그런지는 확인하지 않음 | `/apply/plus/instant/proposal`, `/apply/plus/instant/car-delivery` | 이전 |

---

## 3. 문구·표기 (4건)

| # | 화면 | 내용 | 위치 | 확인 |
|---|---|---|---|---|
| 42 | 차량정보 | 주행거리 확인창이 "350000km가 맞나요?"로 콤마 없이 나옴. 입력란은 350,000 | `pages/apply/self-info-all/index.tsx:280` | 코드, 화면 |
| 43 | 소유자명 입력 | 소유자명 저장(PUT) 실패 얼럿 문구가 "정보 조회 중 에러가 발생하였습니다." | `pages/apply/owner/index.tsx:74` | 코드 |
| 44 | 소유자명 입력 | 소유자명 input의 id·name이 `inputCarNumber`이고, 화면에 보이지 않는 label이 "차량번호 입력" (스크린리더가 읽는 이름) | `pages/apply/owner/index.tsx:149-162` | 코드 |
| 45 | MPM 문서 | 매핑표의 링크 글자는 `4.5 … (2026.02·2026.04)`인데 실제 절 제목은 `(2025.12·2026.03)` | Confluence MPM 통합본 | 이전 |

---

## 4. 코드 정리 후보 (3건)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 46 | 로딩 B타입(`AutoBeginsLoadingBType`, `SelectNeeds`)을 import하는 곳이 없음. `비교견적신청_정보확인중` 지표 선언만 남아 있음 | `components/auto-begins/AutoBeginsLoadingBType/` | 코드(검색) |
| 47 | 사진 등록의 AS-IS 분기는 도달하지 않음. `getToBeTestState`가 항상 `'TO-BE'`를 반환 ("소스 추후 제거" 주석 있음) | `utils/estimate/picture-test.ts:10`, `pages/apply/picture/index.tsx:81-93` | 코드 |
| 48 | `getEncarDomain()`이 hostname 뒤 두 토막으로 도메인을 만들어 localhost에서는 `.undefined.localhost`가 됨. 로컬에서 재진입 플래그 쿠키가 저장되지 않을 것으로 추정 (저장 여부는 확인하지 않음) | `utils/cookies.ts:1-6` | 코드(동작은 추정) |

---

## 5. 추가 (2026-12-03 저녁, 브랜치 캡처를 반복하며 발견)

| # | 내용 | 위치 | 확인 |
|---|---|---|---|
| 49 | 여러 화면이 데이터를 받기 전에 화면 조회 지표를 먼저 보냄. 같은 코드에서도 지표가 한 번 또는 두 번 나가고, 값이 비거나 기본값으로 찍힘. 예: 즉시 판매 제안(재견적 진입)의 `title`이 `믿고플러스`/`믿고재견적`, 명의자 정보의 `estimateid`가 빈 값/`1`, 탁송 예약 정보 조회 지표가 `estimateid` 없이 한 번 더 전송. 41번(2회 전송)과 같은 원인으로 보임 | `/apply/plus/instant/proposal`, `/apply/plus/instant/business-lookup`, `/apply/plus/instant/car-delivery`, `/apply/plus/instant/visit-date` | 지표 (같은 커밋을 3회 캡처해 비교) |
| 50 | 임시 저장 화면의 이동 주소가 `'apply/marget-price'`로 적혀 있음. 앞에 `/`가 없고 `market`의 철자가 다름. `pages/apply` 아래에 `marget-price`라는 화면은 없음 | `pages/apply/temp-save/index.tsx:46` 부근 | 코드(동작은 확인하지 않음) |
| 51 | `pages/` 폴더 안에 부품 파일이 있어 Next가 주소로 내보냄: `/apply/plus/upload-img/_components/_Title`, `/apply/plus/instant/visit-date/components/VisitDatePicker`(및 `…/VisitDatePicker/VisitDatePicker`), `/request-estimate/RequestEstimate`. 두 서비스 모두 `pageExtensions` 설정이 없음 | 해당 파일들 | 코드(주소로 열어 보지는 않음) |
| 52 | 저장한 퍼널 순서와 코드의 이동이 다름. 인스턴트오퍼의 주소 검색·방문 일시·명의자 정보는 다음 단계로 넘어가지 않고 `router.back()`으로 탁송 예약·차량 정보 화면에 돌아오는 하위 화면임 | `pages/apply/plus/instant/{address,visit-date,business-lookup}/index.tsx` | 코드 |

- 1번(상담 센터 `tel:` 번호)은 `feature/PUB-16362-apply_improve` 브랜치에서 `tel:07074671900`으로 고쳐져 있습니다.
