# 네이버 스마트스토어 로스터리 추가 방법

## 1. 수집할 원두 목록 확인

스토어에서 원두만 나오는 카테고리를 열고 상품 이름과 목록 주소를 확인합니다. 여러 카테고리에 나뉘면 각각 확인하고 드립백·캡슐·굿즈 전용 목록은 제외합니다.

기존 네이버 쇼핑 검색 API는 종료됐습니다. 현재 `electron/main.cjs`의 `fetchSmartStoreProducts`는 카테고리 목록을 먼저 읽습니다. 목록에 상품이 없을 때 커머스 API를 추가로 시도하는 판매처는 커피정경(`coffeejg`)뿐입니다.

## 2. 이름과 화면 주소 등록 — `src/data/roasteries.mjs`

`roasteries`에 새 판매처를 추가합니다. 화면에는 등록 순서대로 표시됩니다. 아래 예시의 키와 꺾쇠 안의 값은 실제 판매처에 맞게 바꿉니다.

```js
newRoaster: {
  roasterName: '<로스터리 이름>',
  channelType: 'smartStore',
  sourceUrl: '<원두 카테고리 주소>',
  memo: '스마트스토어 원두 목록에서 가져옵니다.',
},
```

## 3. 수집 방식 등록 — `electron/naverShoppingSearch.cjs`

`SMARTSTORE_SOURCES`에 같은 키로 등록합니다. 판매처 번호와 이름은 자동으로 채워집니다. 화면은 `registry.cjs`에서 수집 대상을 가져오므로 `App.jsx`에 목록을 추가할 필요가 없습니다.

```js
newRoaster: {
  query: '<로스터리 이름> 원두',
  categoryUrl: roasteries.newRoaster.sourceUrl,
  mallNames: ['<스토어 매장명>'],
},
```

카테고리가 여러 개라면 `categoryUrl` 대신 `categoryUrls: [roasteries.newRoaster.sourceUrl, '<두 번째 카테고리 주소>']`처럼 작성합니다. 같은 주소를 두 속성에 중복해서 넣지 않습니다. 화면 주소와 실제 수집 주소가 다르면 각각의 용도에 맞는 값을 사용합니다.

## 4. 검증

새 판매처가 실제로 추가된 수만큼 `scripts/test-collection-contract.cjs`의 예상 판매처 수와 오류 문구를 함께 갱신합니다. 기존 판매처가 빠지거나 중복되지 않았는지 확인합니다.

```bash
npm run contract:test
npm run smartstore:test
npm run build
```

`contract:test`는 화면과 수집 설정을 대조합니다. `smartstore:test`는 일반 카테고리 판매처의 실시간 상품 수를 확인하지 않습니다. 새 판매처는 앱에서 원두를 직접 불러와 이름·용량·가격·품절 상태를 원본 목록과 비교합니다.

---

## 5. 실행 파일 다시 만들기 (BeanPick 앱에 반영) — 빠뜨리기 쉬움

소스만 고치면 **켜놓은 BeanPick 앱에는 반영되지 않습니다.**
앱은 `app/` 폴더에 복사된 코드로 돌아가므로, 실행 파일을 다시 만들어야 새 로스터가 보입니다.

```bash
npm run package:portable
```

- **반드시 BeanPick 앱(BeanPick.exe)을 완전히 종료한 뒤** 실행하세요.
  앱이 켜져 있으면 `app/` 폴더가 잠겨서, 새 빌드가 `app-<날짜시간>` 같은 임시 폴더로 빠집니다.
  (그러면 원래 `app/BeanPick.exe`는 옛날 코드 그대로라 새 로스터가 안 보입니다.)
- 출력이 `... app\BeanPick.exe`로 끝나면 원래 위치에 정상 반영된 것입니다.
  `... app-20260615-...\BeanPick.exe`로 끝나면 앱이 안 닫힌 것이니, 닫고 다시 실행합니다.
- 임시 폴더(`app-<날짜시간>`)가 생겼다면 확인 후 삭제합니다.

> 참고: `npm run build`는 화면 코드(`dist/`)만 새로 만들 뿐, 실행 파일에는 옮겨주지 않습니다.
> 실행 파일 반영은 위 `package:portable`가 담당합니다.

---

## 6. 배포 (사용자 승인 후에만)

현재 브랜치와 배포 대상을 먼저 확인합니다. 커밋·푸시·배포는 사용자가 명시적으로 승인한 범위에서만 진행합니다.

---

## 빠른 체크리스트

- [ ] 원두 카테고리와 스토어 매장명 확인
- [ ] `roasteries.mjs`와 `SMARTSTORE_SOURCES`에 동일한 키로 등록
- [ ] `npm run smartstore:test`와 `npm run contract:test` 통과
- [ ] `npm run build` 통과
- [ ] 앱에서 수집한 원두와 원본 목록 대조
- [ ] **BeanPick 앱 종료 후** `npm run package:portable` → `app\BeanPick.exe`에 반영 확인
- [ ] 배포 대상과 승인 범위 확인
