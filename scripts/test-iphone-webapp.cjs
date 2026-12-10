const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

function loadJsModule(filePath, dependencies = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const output = esbuild.transformSync(code, { loader: 'js', format: 'cjs', target: 'es2020' }).code;
  const module = { exports: {} };

  new Function('exports', 'module', 'require', output)(module.exports, module, (request) => dependencies[request] || {});
  return module.exports;
}

const tastingNotes = loadJsModule('src/services/tastingNotes.js');
const coreFeatures = loadJsModule('src/services/coreFeatures.js', { './tastingNotes.js': tastingNotes, './roastLevel.js': require('../src/services/roastLevel.cjs') });
const publishedSnapshot = loadJsModule('src/services/publishedSnapshot.js', { './coreFeatures.js': coreFeatures });
const githubPublisher = require('../electron/githubPublisher.cjs');
const { createTastingNoteEvidence } = require('../src/services/tastingNotes.cjs');
const failures = [];

function expect(condition, message, details = '') {
  if (!condition) failures.push(`${message}${details ? `: ${details}` : ''}`);
}

async function main() {
  const products = [
    { id: 'bean-a', productName: '에티오피아 구지 워시드', price: 22000, weight: 200, tastingNotes: ['자스민'] },
    { id: 'bean-b', productName: '콜롬비아 시드라', price: 32000, weight: 200, tastingNotes: ['복숭아'] },
  ];
  const staleDisplayProducts = [
    {
      id: 'stale-display',
      productName: '테스트 블렌드',
      price: 28000,
      weight: 500,
      priceOptions: [{
        id: '500g-28000',
        price: 28000,
        weight: 500,
        priceLabel: '28,000원',
        unitPriceLabel: '6,700원/100g',
        originalPrice: 35000,
        originalPriceLabel: '35,000원',
        discountRate: 0,
        discountLabel: '',
      }],
    },
  ];

  const loaded = await publishedSnapshot.loadPublishedSnapshot(async (url) => ({
    ok: true,
    json: async () => ({ publishedAt: '2026-06-14T00:00:00.000Z', products }),
    url,
  }));
  expect(loaded?.products.length === 2, '웹 스냅샷은 products 배열을 읽어야 합니다', String(loaded?.products?.length));
  expect(loaded?.publishedAt === '2026-06-14T00:00:00.000Z', '웹 스냅샷 게시 시각을 보존해야 합니다', loaded?.publishedAt);

  const normalizedLoaded = await publishedSnapshot.loadPublishedSnapshot(async () => ({
    ok: true,
    json: async () => ({ publishedAt: '2026-06-14T00:00:00.000Z', products: staleDisplayProducts }),
  }));
  const normalizedOption = normalizedLoaded?.products?.[0]?.priceOptions?.[0];
  expect(normalizedOption?.unitPriceLabel === '5,600원/100g', '웹 스냅샷의 용량별 단가는 현재 가격·중량으로 재계산해야 합니다', normalizedOption?.unitPriceLabel);
  expect(normalizedOption?.discountRate === 0.2 && normalizedOption?.discountLabel === '20% 할인', '웹 스냅샷의 용량별 할인 표기는 정상가·판매가로 재계산해야 합니다', JSON.stringify(normalizedOption));

  const missing = await publishedSnapshot.loadPublishedSnapshot(async () => ({ ok: false, status: 404 }));
  expect(missing === null, 'products.json이 없으면 조용히 null을 돌려줘야 합니다');

  const invalid = await publishedSnapshot.loadPublishedSnapshot(async () => ({
    ok: true,
    json: async () => ({ publishedAt: '2026-06-14T00:00:00.000Z', products: 'not-array' }),
  }));
  expect(invalid === null, 'products가 배열이 아니면 스냅샷으로 쓰면 안 됩니다');
  expect(publishedSnapshot.getPublishButtonLabel({ status: 'idle' }) === '아이폰 게시', '대기 중 게시 버튼 문구가 맞아야 합니다');
  expect(publishedSnapshot.getPublishButtonLabel({ status: 'loading' }) === '게시 중', '게시 중 버튼 문구가 맞아야 합니다');
  expect(publishedSnapshot.getPublishButtonLabel({ status: 'success' }) === '게시 완료', '게시 성공 후 버튼 문구가 완료로 남아야 합니다');
  expect(publishedSnapshot.getPublishButtonLabel({ status: 'error' }) === '게시 실패', '게시 실패 후 버튼 문구가 실패로 남아야 합니다');

  const snapshot = githubPublisher.buildGithubSnapshot(products, '2026-06-14T01:02:03.000Z');
  expect(snapshot.count === 2, '게시 JSON에는 상품 개수가 들어가야 합니다', String(snapshot.count));
  expect(snapshot.products[0].id === 'bean-a', '게시 JSON에는 현재 상품 목록이 그대로 들어가야 합니다');

  const notePreservedAt = '2026-06-13T00:00:00.000Z';
  const currentNoteProducts = [
    { id: 'same-bean', roasterName: '테스트 로스터리', productName: '같은 원두', price: 20000, weight: 200, tastingNotes: [], acidityScore: null, acidityScoreSource: 'tastingNotes' },
    { id: 'fresh-bean', roasterName: '테스트 로스터리', productName: '새 노트 원두', price: 21000, weight: 200, tastingNotes: ['다크초콜릿'], tastingNoteEvidence: createTastingNoteEvidence(['다크초콜릿'], 'https://example.com/fresh-bean'), tastingNotesPreservedAt: notePreservedAt, acidityScore: null, acidityScoreSource: 'tastingNotes' },
    { id: 'first-preserve', roasterName: '테스트 로스터리', productName: '최초 보존 원두', price: 21500, weight: 200, tastingNotes: [], acidityScore: null, acidityScoreSource: 'tastingNotes' },
    { id: 'new-bean', roasterName: '테스트 로스터리', productName: '동명 원두', price: 22000, weight: 200, tastingNotes: [] },
    { id: 'removed-note', roasterName: '테스트 로스터리', productName: '근거 없는 노트', price: 23000, weight: 200, tastingNotes: ['자스민'], acidityScore: 0.8, acidityScoreSource: 'tastingNotes' },
    { id: 'scale-note', roasterName: '테스트 로스터리', productName: '막대값 원두', price: 24000, weight: 200, tastingNotes: [], tasteScale: { acidity: 2, sweetness: 4, max: 5 }, acidityScore: 0.8, acidityScoreSource: 'tastingNotes' },
  ];
  const currentNoteProductsBeforePublish = JSON.stringify(currentNoteProducts);
  const notePreservationSnapshot = githubPublisher.buildGithubSnapshot(currentNoteProducts, '2026-06-14T01:02:03.000Z', {
    previousSnapshot: {
      products: [
        { id: 'same-bean', roasterName: '테스트 로스터리', productName: '같은 원두', price: 20000, weight: 200, tastingNotes: ['자스민', '가짜노트'], tastingNoteEvidence: createTastingNoteEvidence(['자스민'], 'https://example.com/same-bean'), tastingNotesPreservedAt: notePreservedAt },
        { id: 'fresh-bean', roasterName: '테스트 로스터리', productName: '새 노트 원두', price: 21000, weight: 200, tastingNotes: ['복숭아'] },
        { id: 'first-preserve', roasterName: '테스트 로스터리', productName: '최초 보존 원두', price: 21500, weight: 200, tastingNotes: ['꿀'], tastingNoteEvidence: createTastingNoteEvidence(['꿀'], 'https://example.com/first-preserve') },
        { id: 'old-bean', roasterName: '테스트 로스터리', productName: '동명 원두', price: 22000, weight: 200, tastingNotes: ['캐러멜'] },
      ],
    },
  });
  const preservedNoteProduct = notePreservationSnapshot.products.find((product) => product.id === 'same-bean');
  const freshNoteProduct = notePreservationSnapshot.products.find((product) => product.id === 'fresh-bean');
  const firstPreservedProduct = notePreservationSnapshot.products.find((product) => product.id === 'first-preserve');
  const newProduct = notePreservationSnapshot.products.find((product) => product.id === 'new-bean');
  const removedNoteProduct = notePreservationSnapshot.products.find((product) => product.id === 'removed-note');
  const scaleProduct = notePreservationSnapshot.products.find((product) => product.id === 'scale-note');
  expect(
    preservedNoteProduct?.tastingNotes?.join(',') === '자스민',
    '새 수집 노트만 비었으면 같은 상품의 이전 유효 노트를 보존해야 합니다',
    JSON.stringify(preservedNoteProduct),
  );
  expect(
    preservedNoteProduct?.tastingNotesPreservedAt === notePreservedAt,
    '반복 보존 시 최초 보존 시각을 유지해야 합니다',
    preservedNoteProduct?.tastingNotesPreservedAt,
  );
  expect(freshNoteProduct?.tastingNotes?.join(',') === '다크초콜릿', '새로 수집된 노트가 있으면 이전 노트로 덮으면 안 됩니다');
  expect(!freshNoteProduct?.tastingNotesPreservedAt, '새 노트가 다시 수집되면 이전 보존 표시를 제거해야 합니다');
  expect(
    firstPreservedProduct?.tastingNotesPreservedAt === '2026-06-14T01:02:03.000Z',
    '처음 이전 노트를 보존할 때 현재 게시 시각을 기록해야 합니다',
    firstPreservedProduct?.tastingNotesPreservedAt,
  );
  expect(newProduct?.tastingNotes?.length === 0, '이름만 같은 다른 상품에 이전 노트를 붙이면 안 됩니다', JSON.stringify(newProduct));
  expect(
    notePreservationSnapshot.quality.preservedTastingNoteCount === 2,
    '게시 품질 정보에 맛정보 보존 상품 수를 기록해야 합니다',
    JSON.stringify(notePreservationSnapshot.quality),
  );
  for (const product of notePreservationSnapshot.products) {
    const [recomputed] = coreFeatures.normalizeProducts([product]);
    expect(
      product.acidityScore === recomputed.acidityScore,
      '게시 스냅샷의 산미 점수는 최종 노트와 막대값으로 다시 계산해야 합니다',
      `${product.id}: ${product.acidityScore} !== ${recomputed.acidityScore}`,
    );
    expect(
      product.acidityScoreSource === recomputed.acidityScoreSource,
      '게시 스냅샷의 산미 점수 출처는 최종 노트와 막대값에 맞아야 합니다',
      `${product.id}: ${product.acidityScoreSource} !== ${recomputed.acidityScoreSource}`,
    );
  }
  expect(removedNoteProduct?.tastingNotes?.length === 0, '근거가 사라진 노트는 게시 스냅샷에서 제거해야 합니다');
  expect(Math.abs(scaleProduct?.acidityScore - (-0.2)) < 1e-9 && scaleProduct?.acidityScoreSource === 'tasteScale', '신맛/단맛 막대가 있으면 게시 산미 점수도 막대값 기준이어야 합니다', JSON.stringify(scaleProduct));
  expect(
    JSON.stringify(currentNoteProducts) === currentNoteProductsBeforePublish,
    '게시 스냅샷을 만들면서 현재 수집 상품 원본을 바꾸면 안 됩니다',
  );

  const oldSha = 'a'.repeat(40);
  const previousContent = Buffer.from(JSON.stringify({
    ...snapshot, publishedAt: '2026-06-14T00:00:00.000Z',
  }), 'utf8').toString('base64');
  const calls = [];
  const result = await githubPublisher.publishProductsToGitHub({
    products,
    token: 'ghp_test',
    owner: 'Spacer2132',
    repo: 'beanpick',
    branch: 'main',
    path: 'docs/products.json',
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      if (!options.method) {
        return { ok: true, json: async () => ({ sha: oldSha, encoding: 'base64', content: previousContent }) };
      }
      return { ok: true, json: async () => ({ content: { path: 'docs/products.json' }, commit: { sha: 'new-sha' } }) };
    },
    now: () => '2026-06-14T01:02:03.000Z',
  });

  expect(result.ok === true, 'GitHub 게시 성공 결과를 돌려줘야 합니다', JSON.stringify(result));
  expect(calls.length === 2, 'GitHub Contents API는 sha 확인 GET 후 PUT을 호출해야 합니다', String(calls.length));
  expect(calls[0].url.includes('/repos/Spacer2132/beanpick/contents/docs/products.json'), 'GET 주소는 docs/products.json을 가리켜야 합니다', calls[0].url);
  const putOptions = calls[1]?.options;
  expect(putOptions?.method === 'PUT', '두 번째 호출은 PUT이어야 합니다', putOptions?.method);
  expect(putOptions?.headers?.Authorization === 'Bearer ghp_test', '토큰은 Authorization 헤더로 보내야 합니다');

  const putBody = putOptions?.body ? JSON.parse(putOptions.body) : null;
  const decoded = putBody?.content ? JSON.parse(Buffer.from(putBody.content, 'base64').toString('utf8')) : null;
  expect(putBody?.sha === oldSha, '기존 파일이 있으면 sha를 넣어 갱신해야 합니다', putBody?.sha);
  expect(decoded?.products?.length === 2 && decoded.count === 2, 'PUT 본문에는 base64 JSON 스냅샷이 들어가야 합니다', JSON.stringify(decoded));

  const missingBodyCalls = [];
  const missingBody = await githubPublisher.publishProductsToGitHub({
    products,
    token: 'ghp_test',
    fetchImpl: async (url, options = {}) => {
      missingBodyCalls.push({ url, method: options.method ?? 'GET' });
      if (url.endsWith(`/git/blobs/${oldSha}`)) {
        return { ok: true, json: async () => ({ encoding: 'base64', content: '' }) };
      }
      return { ok: true, json: async () => ({ sha: oldSha, encoding: 'none', content: '' }) };
    },
  });
  expect(missingBody.ok === false && /기존 게시본 본문/.test(missingBody.error),
    '같은 SHA의 blob에도 본문이 없으면 게시를 중단해야 합니다', missingBody.error);
  expect(missingBodyCalls.length === 2 && missingBodyCalls[1]?.url.endsWith(`/git/blobs/${oldSha}`)
    && missingBodyCalls.every(({ method }) => method === 'GET'),
    '기존 게시본을 읽지 못했을 때 PUT으로 덮어쓰면 안 됩니다', JSON.stringify(missingBodyCalls));
  const largeSha = 'a'.repeat(40);
  const newerSha = 'b'.repeat(40);
  const responseJson = (json) => ({ ok: true, json: async () => json });
  const encode = (json) => Buffer.from(JSON.stringify(json)).toString('base64');
  const image1 = 'https://shop.example.com/image1.jpg';
  const image2 = 'https://shop.example.com/image2.jpg';
  const withoutPhoto = products.map((p) => ({
    ...p, roasterName: '테스트 로스터리', productUrl: 'https://shop.example.com/products/' + p.id, imageUrl: '',
  }));
  const withPhoto = (url) => ({ products: withoutPhoto.map((p) => ({ ...p, imageUrl: url })) });
  const largeCalls = [];
  const largeFile = await githubPublisher.publishProductsToGitHub({
    products: withoutPhoto,
    token: 'test-token',
    fetchImpl: async (url, options) => {
      largeCalls.push(url);
      if (options.method === 'PUT') {
        const body = JSON.parse(options.body);
        const data = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        expect(body.sha === largeSha && data.products.every((p) => p.imageUrl === image1), '큰 이전 파일의 사진과 SHA를 보존해야 합니다');
        return responseJson({});
      }
      if (url.endsWith('/git/blobs/' + largeSha)) {
        return responseJson({ encoding: 'base64', content: encode(withPhoto(image1)) });
      }
      return responseJson({ sha: largeSha, encoding: 'none', content: '' });
    },
  });
  expect(largeFile.ok && largeCalls.length === 3, '큰 파일은 SHA로 본문을 읽고 나서 게시해야 합니다');
  for (const invalidBlob of [false, true]) {
    let writes = 0;
    const unreadable = await githubPublisher.publishProductsToGitHub({
      products: withoutPhoto,
      token: 'test-token',
      fetchImpl: async (url, options) => {
        if (options.method === 'PUT') { writes += 1; return responseJson({}); }
        if (url.includes('/git/blobs/')) {
          return invalidBlob ? responseJson({ encoding: 'base64', content: encode({}) }) : { ok: false, status: 403 };
        }
        return responseJson({ sha: largeSha, encoding: 'none', content: '' });
      },
    });
    expect(!unreadable.ok && writes === 0, '기존 파일을 읽지 못하면 PUT을 하지 않아야 합니다');
  }
  const attempts = [];
  let reads = 0;
  const retried = await githubPublisher.publishProductsToGitHub({
    products: withoutPhoto,
    token: 'test-token',
    fetchImpl: async (_url, options) => {
      if (options.method !== 'PUT') {
        reads += 1;
        return responseJson({ sha: reads === 1 ? largeSha : newerSha, content: encode(withPhoto(reads === 1 ? image1 : image2)) });
      }
      attempts.push(JSON.parse(options.body));
      return attempts.length === 1 ? { ok: false, status: 409, text: async () => '' } : responseJson({});
    },
  });
  const retrySnapshot = attempts[1] && JSON.parse(Buffer.from(attempts[1].content, 'base64').toString('utf8'));
  expect(retried.ok && attempts[1]?.sha === newerSha && retrySnapshot?.products.every((p) => p.imageUrl === image2),
    '게시 충돌 뒤 최신 파일의 사진을 보존해야 합니다');

  const noToken = await githubPublisher.publishProductsToGitHub({
    products,
    token: '',
    fetchImpl: async () => {
      throw new Error('호출되면 안 됨');
    },
  });
  expect(noToken.ok === false && /GITHUB_TOKEN=/.test(noToken.error), '토큰이 없으면 GitHub를 호출하지 않고 안내해야 합니다', JSON.stringify(noToken));

  const appSource = fs.readFileSync('src/App.jsx', 'utf8');
  expect(
    /bean-price-unit-value/.test(appSource) && /bean-price-unit-suffix/.test(appSource),
    '카드 단가는 가격과 100g 단위를 나눠서 렌더링해야 합니다',
  );
  expect(
    /bean-price-weight-row[\s\S]*bean-price-more-pill/.test(appSource),
    '추가 용량 표시는 가격 박스 안의 용량 행에 있어야 합니다',
  );

  // 검색 입력 지연 회귀 방지: 상품별 정규화 색인은 상품 데이터가 바뀔 때만 만들어야 한다.
  const productSearchIndexMemo = appSource.match(/const productSearchIndexes = React\.useMemo\(\(\) => \([\s\S]*?\), \[([^\]]*)\]\);/);
  expect(
    Boolean(productSearchIndexMemo) && productSearchIndexMemo[1].trim() === 'products',
    '상품 검색 색인은 products가 바뀔 때만 다시 만들어야 합니다',
    productSearchIndexMemo ? productSearchIndexMemo[1].trim() : '색인 useMemo 없음',
  );
  const suggestionCandidateMemo = appSource.match(/const searchSuggestionCandidates = React\.useMemo\(\(\) => \{[\s\S]*?\}, \[([^\]]*)\]\);/);
  expect(
    Boolean(suggestionCandidateMemo) && suggestionCandidateMemo[1].trim() === 'availableProducts',
    '검색 추천 후보도 상품 데이터(availableProducts)가 바뀔 때만 구성해야 합니다',
    suggestionCandidateMemo ? suggestionCandidateMemo[1].trim() : '후보 useMemo 없음',
  );
  expect(
    /matchesSmartSearchIndex\(productSearchIndexes\.get\(product\), compiledSearchQuery\)/.test(appSource)
      && !/matchesSmartSearch\(productSearchText\(/.test(appSource),
    '상품 목록 검색은 키 입력마다 검색 텍스트를 다시 만들지 말고 미리 만든 색인을 써야 합니다',
  );

  const stylesSource = fs.readFileSync('src/styles.css', 'utf8');
  expect(
    /\.bean-price-option \.bean-price-more-pill\s*\{[\s\S]*?display:\s*inline-flex/.test(stylesSource)
      && /\.bean-price-option \.bean-price-more-label\s*\{[\s\S]*?display:\s*inline/.test(stylesSource),
    '추가 용량 배지의 숫자와 문구는 일반 아이폰 폭에서 한 줄로 보여야 합니다',
  );
  const mobileStyles = stylesSource.match(/@media \(max-width: 520px\) \{[\s\S]*?\n\}/)?.[0] || '';
  expect(
    /\.bean-footer \.bean-price-option\s*\{[\s\S]*?min-height:\s*100px/.test(mobileStyles),
    '아이폰 카드 가격 박스는 내용과 관계없이 100px 높이를 확보해야 합니다',
  );
  expect(
    /\.bean-price-unit\.is-placeholder/.test(stylesSource),
    '중복 단가를 숨겨도 가격 줄 정렬을 유지하는 자리가 있어야 합니다',
  );
  expect(
    /bean-price-more-label/.test(appSource)
      && /@media \(max-width: 360px\)[\s\S]*?\.bean-price-option span\.bean-price-more-label\s*\{[\s\S]*?display:\s*none/.test(stylesSource),
    '아주 좁은 화면에서는 추가 용량 문구를 숫자만 남겨 카드 넘침을 막아야 합니다',
  );
  expect(
    /@media \(max-width: 360px\)[\s\S]*?\.bean-footer \.bean-price-unit\s*\{[\s\S]*?flex-direction:\s*column/.test(stylesSource),
    '아주 좁은 화면에서는 100g당 단가를 두 줄로 접어 가격 박스 넘침을 막아야 합니다',
  );
  expect(
    !/@media \(max-width: 360px\)[\s\S]*?\.bean-price-unit-suffix::before\s*\{[\s\S]*?content:\s*none/.test(stylesSource),
    '두 줄 단가에서도 /100g 표시는 유지해야 합니다',
  );
  expect(
    /<button className="bean-image-link"[\s\S]*onClick=\{\(\) => onSelect\(product\)\}/.test(appSource),
    '아이폰에서 카드 이미지를 누르면 외부몰이 아니라 앱 상세창을 열어야 합니다',
  );
  expect(
    /storeLink/.test(appSource) && /원두 목록 보기/.test(appSource) && /상품 페이지 열기/.test(appSource),
    '스마트스토어 상세창에는 원두 목록 링크와 상품 페이지 링크가 구분되어야 합니다',
  );
  expect(
    /aria-label="필터"/.test(appSource) && !/🫘/.test(appSource) && !/>Filters</.test(appSource),
    '필터 시트 이름은 한국어 "필터"이고 이모지를 쓰지 않아야 합니다',
  );
  expect(
    !/조건으로 찾기|조건으로 고르기|펼치기/.test(appSource),
    '상세검색 접기 버튼에는 조건으로 찾기/고르기 또는 펼치기 문구가 보이면 안 됩니다',
  );
  expect(
    /capacityFilter/.test(appSource) && />100g</.test(appSource) && />200g</.test(appSource) && />500g</.test(appSource) && /1kg/.test(appSource)
      && !/100g ↓|200g 이상|500g 이상/.test(appSource),
    '상세검색에는 용량별로 찾는 조건이 있어야 합니다',
  );
  expect(
    !/관심 변화|가격 기록|가격 변화 그래프|priceDelta/.test(appSource),
    '관심 원두 화면과 상세창에는 가격 변화 추적 UI가 없어야 합니다',
  );
  expect(
    !/>가격순</.test(appSource) && !/sortMode === 'price'/.test(appSource) && !/setSortMode\('price'\)/.test(appSource),
    '가격순 정렬은 100g당 정렬과 겹치므로 화면에서 제거해야 합니다',
  );

  const electronMainSource = fs.readFileSync('electron/main.cjs', 'utf8');
  expect(
    /LIVE_SOURCE_LOAD_CONCURRENCY\s*=\s*3/.test(appSource)
      && /mapWithConcurrency\(tasks, LIVE_SOURCE_LOAD_CONCURRENCY/.test(appSource),
    '자동 수집은 모든 로스터리 요청을 동시에 시작하지 않고 제한된 동시성으로 실행해야 합니다',
  );
  expect(
    /오늘의 원두 불러오기/.test(electronMainSource) && /button\.click\(\)/.test(electronMainSource),
    '자동 게시 러너는 앱 시작 후 원두 불러오기 버튼을 직접 눌러야 합니다',
  );
  expect(
    /app\.exit\(process\.exitCode \|\| 0\)/.test(electronMainSource),
    '자동 게시 실패 시 Electron 종료 코드가 GitHub Actions 실패로 전달되어야 합니다',
  );

  const docsIndexSource = fs.readFileSync('docs/index.html', 'utf8');
  const docsScriptPath = docsIndexSource.match(/src="\.\/([^"]+\.js)"/)?.[1] || '';
  const docsStylePath = docsIndexSource.match(/href="\.\/([^"]+\.css)"/)?.[1] || '';
  expect(docsScriptPath && fs.existsSync(path.join('docs', docsScriptPath)), '아이폰 웹앱 HTML은 실제 존재하는 JS 번들을 가리켜야 합니다', docsScriptPath);
  expect(docsStylePath && fs.existsSync(path.join('docs', docsStylePath)), '아이폰 웹앱 HTML은 실제 존재하는 CSS 번들을 가리켜야 합니다', docsStylePath);

  const workflowSource = fs.readFileSync('.github/workflows/publish-iphone-snapshot.yml', 'utf8');
  expect(
    /node scripts\/prepare-pages\.cjs/.test(workflowSource) && /git add docs/.test(workflowSource),
    '자동 아이폰 게시 workflow는 products.json뿐 아니라 docs 앱 번들도 게시해야 합니다',
  );

  if (failures.length > 0) {
    console.error('[iphone-webapp:test] 실패');
    failures.forEach((failure) => console.error(` - ${failure}`));
    process.exit(1);
  }

  console.log('[iphone-webapp:test] 통과: 웹 스냅샷 읽기와 GitHub 게시 요청 확인 완료');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
