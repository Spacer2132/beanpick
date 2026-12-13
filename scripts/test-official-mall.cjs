const fs = require('node:fs');
const esbuild = require('esbuild');
const tastingNoteTools = require('../src/services/tastingNotes.cjs');
const stockStatusTools = require('../src/services/adapters/stockStatus.cjs');
const cafe24DetailParser = require('../src/services/adapters/cafe24DetailParser.cjs');

const MAX_CATEGORY_PAGES = 5;
const SOURCES = {
  terarosa: {
    label: '테라로사',
    sourceUrl: 'https://www.terarosa.com/product/list/?category=12',
    apiUrl: 'https://www.terarosa.com/api/product/list/',
    categoryNo: '12',
    pageSize: 28,
    type: 'terarosaApi',
  },
  momos: {
    label: '모모스커피',
    sourceUrl: 'https://momos.co.kr/shop',
  },
  namusairo: {
    label: '나무사이로',
    sourceUrl: 'https://namusairo.com/category/coffee/91/',
    categoryNo: '91',
    verifyStockFromDetail: true,
    detailOrigin: 'https://namusairo.com',
  },
  fritz: {
    label: '프릳츠 커피 컴퍼니',
    sourceUrl: 'https://fritz.co.kr/product/list.html?cate_no=48',
    categoryNo: '48',
    verifyStockFromDetail: true,
    detailOrigin: 'https://fritz.co.kr',
  },
  coffeelibre: {
    label: '커피리브레',
    sourceUrl: 'https://coffeelibre.kr/product/list.html?cate_no=47',
    categoryNo: '47',
    verifyStockFromDetail: true,
    detailOrigin: 'https://coffeelibre.kr',
  },
  werk: {
    label: '베르크커피',
    sourceUrl: 'https://werk.co.kr/',
    verifyStockFromDetail: true,
    detailOrigin: 'https://werk.co.kr',
  },
  deepbluelake: {
    label: '딥블루레이크',
    sourceUrl: 'https://dblcoffee.com/product/list.html?cate_no=24',
    categoryNo: '24',
    verifyStockFromDetail: true,
    detailOrigin: 'https://dblcoffee.com',
  },
  hellcafe: {
    label: '헬카페',
    sourceUrl: 'https://hellcafe.co.kr/store/store.html',
    categoryNo: '1',
    verifyStockFromDetail: true,
    detailOrigin: 'https://hellcafe.co.kr',
  },
  centercoffee: {
    label: '센터커피',
    sourceUrl: 'https://www.centercoffee.co.kr/67',
    maxPages: 2,
    pageUrl(pageNumber) {
      if (pageNumber === 1) return this.sourceUrl;
      return `https://www.centercoffee.co.kr/ajax/get_shop_list_view.cm?page=${pageNumber}&pagesize=12&category=s20190728fa16756cae2c6&sort=recent&menu_url=%2F67%2F`;
    },
  },
  coffee502: {
    label: '502커피로스터스',
    sourceUrl: 'https://502coffee.com/category/%EC%9B%90%EB%91%90/24/',
    categoryNo: '24',
    verifyStockFromDetail: true,
    detailOrigin: 'https://502coffee.com',
  },
};

const GENERIC_BLOCKED_WORDS = [
  '드립백',
  '브루백',
  '캡슐',
  '콜드브루',
  'rtd',
  '굿즈',
  '텀블러',
  '머그',
  '티셔츠',
  '에코백',
  '인스턴트',
  'liquid',
  'stick',
  'teabag',
  '쇼핑백',
];

const SOURCE_BLOCKED_WORDS = {
  terarosa: ['선물', '쿨러백', '드립백', '머그', '스틱', '액상', '카페라테', '블록', '케이크', '파우더'],
};

const mainSource = fs.readFileSync(require.resolve('../electron/main.cjs'), 'utf8');
if (!mainSource.includes("const MOMOS_SOURCE_URL = 'https://momos.co.kr/shop';")) {
  throw new Error('모모스가 원두 기획전 목록을 수집하고 있습니다. 쇼핑 전체 목록을 써야 합니다.');
}
if (!mainSource.includes("config.sourceId === 'momos' ? isLikelyMomosBeanProductName : undefined")) {
  throw new Error('모모스 상세보강이 원두가 아닌 상품까지 조회합니다.');
}
if (!mainSource.includes('const [detailPage, omsPayload] = await Promise.all([')) {
  throw new Error('Imweb 상세보강이 OMS 우선 병렬 호출 순서를 사용하지 않습니다.');
}

function loadTsModule(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const output = esbuild.transformSync(code, { loader: 'ts', format: 'cjs', target: 'es2020' }).code;
  const module = { exports: {} };

  new Function('exports', 'module', 'require', output)(module.exports, module, (request) => {
    if (request === '../../data/roasteries.mjs') return require('../src/data/roasteries.mjs');
    if (String(request).includes('tastingNotes')) return tastingNoteTools;
    if (String(request).includes('stockStatus')) return stockStatusTools;
    return {};
  });
  return module.exports;
}

function assertStockStatusSamples() {
  const hiddenSoldOutHtml = `
    <li>
      <a class="soldOut displaynone"><div><p>SOLD OUT</p></div></a>
      <a class="product-link">판매 중 상품</a>
    </li>
  `;
  const visibleSoldOutHtml = `
    <li>
      <div class="sold"><b>sold out</b></div>
      <a class="product-link">품절 상품</a>
    </li>
  `;

  const hiddenKoreanSoldOutHtml = '<li><span class="displaynone">\uD488\uC808</span><a>\uD310\uB9E4 \uC911</a></li>';
  const visibleKoreanSoldOutHtml = '<li><strong>\uC77C\uC2DC\uD488\uC808</strong></li>';

  if (stockStatusTools.isSoldOutFromHtml(hiddenSoldOutHtml)) {
    throw new Error('숨겨진 SOLD OUT 템플릿을 품절로 판정했습니다.');
  }
  if (!stockStatusTools.isSoldOutFromHtml(visibleSoldOutHtml)) {
    throw new Error('보이는 SOLD OUT 표시를 품절로 판정하지 못했습니다.');
  }
  if (stockStatusTools.isSoldOutFromHtml(hiddenKoreanSoldOutHtml)) {
    throw new Error('Hidden Korean soldout markup was treated as sold out.');
  }
  if (!stockStatusTools.isSoldOutFromHtml(visibleKoreanSoldOutHtml)) {
    throw new Error('Visible Korean soldout text was not treated as sold out.');
  }
}

function assertCenterCoffeeOcrSample(cafe24Adapter, centerConfig) {
  const html = `
    <div class="_shop_item"
      data-product-properties='{&quot;idx&quot;:192,&quot;code&quot;:&quot;s20210429a93f95707b766&quot;,&quot;name&quot;:&quot;Colombia Granja La Esperanza Cerro Azul Geisha Honey&quot;,&quot;original_price&quot;:31000,&quot;price&quot;:31000,&quot;image_url&quot;:&quot;https://example.com/center.png&quot;}'
    >
      <span data-beanpick-ocr="SHINE MUSCAT&#10;MELON&#10;GREEN APPLE"></span>
      <a href="/67/?idx=192"><h2>Colombia Granja La Esperanza Cerro Azul Geisha Honey</h2></a>
    </div>
  `;
  const [product] = cafe24Adapter.parseImwebProducts(html, centerConfig);
  const notes = product?.tastingNotes || [];
  const expected = ['샤인머스캣', '멜론', '청사과'];
  const missing = expected.filter((note) => !notes.includes(note));

  if (missing.length > 0 || notes.includes('꿀')) {
    throw new Error(`센터커피 OCR 노트 파싱 실패: ${notes.join(', ') || '(없음)'}`);
  }
}

function assertTerarosaPromoNoteSample(terarosaAdapter) {
  // 테라로사 본문 이미지 OCR에는 Tasting Note 라벨 없이 원두명 뒤에 영어 노트 목록이 온다.
  const ocrText = [
    '브라질 산투안토니우 엔리케',
    'Hes 펄프드 내추럴',
    '밀크초콜릿의 부드러운 단맛과 sojeol',
    'Milk Chocolate, Hazelnut, Nougat, Clean Finish',
    '원산지 브라질 X14 Santo Antonio',
  ].join('\n');
  const notes = terarosaAdapter.parseNotesNearProductName('[커피 페스타 1+1] 6월 KING콩 브라질 산투안토니우 엔리케+싱글오리진', ocrText);

  if (!notes.includes('밀크초콜릿') || !notes.includes('헤이즐넛')) {
    throw new Error(`테라로사 상품명 근처 노트 파싱 실패: ${notes.join(', ') || '(없음)'}`);
  }
}

function assertOriginalPriceSamples(cafe24Adapter, configs) {
  const cafe24Html = `
    <ul>
      <li id="anchorBoxId_123">
        <a href="/product/colombia-sale-coffee-200g/123/category/91/display/1/"><img src="https://example.com/bean.jpg" alt="Colombia Sale Coffee 200g" /></a>
        <p class="name"><a>Colombia Sale Coffee 200g</a></p>
        <span ec-data-price="28000"></span>
        <span class="consumer">소비자가 40,000원</span>
      </li>
    </ul>
  `;
  const [cafe24Product] = cafe24Adapter.parseCafe24Products(cafe24Html, configs.namusairo);
  if (cafe24Product?.originalPrice !== 40000) {
    throw new Error(`Cafe24 원래가 수집 실패: ${cafe24Product?.originalPrice || '(없음)'}`);
  }

  // 신형 cafe24 스킨(나무사이로): 정상가가 취소선으로 판매가보다 '먼저' 나온다.
  // 첫 금액(취소선 정상가)을 판매가로 오인하면 안 되고, 실제 판매가와 정상가를 따로 잡아야 한다.
  const cafe24StruckHtml = `
    <ul>
      <li id="anchorBoxId_854">
        <div class="description">
          <strong class="name"><a href="/product/pick-블렌드/854/category/91/display/1/">PiCK! 블렌드</a></strong>
          <ul class="xans-element- xans-product xans-product-listitem spec">
            <li><strong class="title displaynone"><span style="font-size:14px;color:#000000;">판매가</span> :</strong><span style="font-size:14px;color:#000000;text-decoration:line-through;">&#8361;43,500</span><span id="span_product_tax_type_text" style="text-decoration:line-through;"> </span></li>
            <li><strong class="title "><span style="font-size:14px;color:#a80505;"></span> :</strong><span style="font-size:14px;color:#a80505;">&#8361;39,150</span></li>
          </ul>
        </div>
      </li>
    </ul>
  `;
  const [cafe24StruckProduct] = cafe24Adapter.parseCafe24Products(cafe24StruckHtml, configs.namusairo);
  if (cafe24StruckProduct?.price !== 39150) {
    throw new Error(`Cafe24 취소선 할인 판매가 수집 실패(정상가를 판매가로 오인): ${cafe24StruckProduct?.price}`);
  }
  if (cafe24StruckProduct?.originalPrice !== 43500) {
    throw new Error(`Cafe24 취소선 정상가 수집 실패: ${cafe24StruckProduct?.originalPrice || '(없음)'}`);
  }

  const imwebHtml = `
    <div class="_shop_item"
      data-product-properties='{&quot;idx&quot;:193,&quot;code&quot;:&quot;discount&quot;,&quot;name&quot;:&quot;Colombia Discount Geisha Honey&quot;,&quot;original_price&quot;:40000,&quot;price&quot;:28000,&quot;image_url&quot;:&quot;https://example.com/center-sale.png&quot;}'
    >
      <a href="/67/?idx=193"><h2>Colombia Discount Geisha Honey</h2></a>
    </div>
  `;
  const [imwebProduct] = cafe24Adapter.parseImwebProducts(imwebHtml, configs.centercoffee);
  if (imwebProduct?.originalPrice !== 40000) {
    throw new Error(`Imweb 원래가 수집 실패: ${imwebProduct?.originalPrice || '(없음)'}`);
  }

  const noDiscountHtml = `
    <div class="_shop_item"
      data-product-properties='{&quot;idx&quot;:194,&quot;code&quot;:&quot;nodiscount&quot;,&quot;name&quot;:&quot;Colombia Normal Geisha Honey&quot;,&quot;original_price&quot;:28000,&quot;price&quot;:28000,&quot;image_url&quot;:&quot;https://example.com/center-normal.png&quot;}'
    >
      <a href="/67/?idx=194"><h2>Colombia Normal Geisha Honey</h2></a>
    </div>
  `;
  const [noDiscountProduct] = cafe24Adapter.parseImwebProducts(noDiscountHtml, configs.centercoffee);
  if (noDiscountProduct?.originalPrice) {
    throw new Error(`판매가와 같은 원래가를 할인으로 분류했습니다: ${noDiscountProduct.originalPrice}`);
  }
}

function assertCafe24DetailWeightSample() {
  const detailHtml = `
    <script>
      var option_stock_data = '{\\"P00000TZ000A\\":{\\"option_value_orginal\\":[\\"60g\\",\\"whole bean\\"],\\"option_name_original\\":[\\"용량\\",\\"분쇄도\\"]}}';
    </script>
    <select option_title="용량">
      <option value="*">- [필수] 옵션을 선택해 주세요 -</option>
      <option value="60g">60g</option>
    </select>
  `;
  const info = cafe24DetailParser.parseCafe24DetailInfo(detailHtml);
  if (info.weight !== 60) {
    throw new Error(`Cafe24 상세 옵션 용량 수집 실패: ${info.weight || '(없음)'}`);
  }
}

function assertCafe24DetailPriceOptionsSamples() {
  const deepBlueLikeHtml = `
    <meta property="product:price:amount" content="22000" />
    <script>
      var option_stock_data = '{\\"A\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":20000,\\"option_value_orginal\\":[\\"16g\\"],\\"option_name_original\\":[\\"용량\\"]},\\"B\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":22000,\\"option_value_orginal\\":[\\"200g\\"],\\"option_name_original\\":[\\"용량\\"]}}';
    </script>
  `;
  const deepBlueInfo = cafe24DetailParser.parseCafe24DetailInfo(deepBlueLikeHtml);
  if (deepBlueInfo.priceOptions?.map((option) => option.weight).join(',') !== '16,200'
    || deepBlueInfo.priceOptions?.[0]?.price !== 20000) {
    throw new Error(`16g 공식몰 옵션이 누락되었습니다: ${JSON.stringify(deepBlueInfo.priceOptions)}`);
  }

  const momosLikeHtml = `
    <meta property="product:price:amount" content="31000" />
    <script>
      var option_name_mapper = '분쇄옵션#$%중량';
      var option_stock_data = '{\\"A\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":31000,\\"option_value_orginal\\":[\\"홀빈\\",\\"200g\\"],\\"option_name_original\\":[\\"분쇄옵션\\",\\"중량\\"]},\\"B\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":62000,\\"option_value_orginal\\":[\\"홀빈\\",\\"500g\\"],\\"option_name_original\\":[\\"분쇄옵션\\",\\"중량\\"]}}';
    </script>
  `;
  const momosInfo = cafe24DetailParser.parseCafe24DetailInfo(momosLikeHtml);
  const momosWeights = (momosInfo.priceOptions || []).map((option) => option.weight);
  if (JSON.stringify(momosWeights) !== JSON.stringify([200, 500])) {
    throw new Error(`Cafe24 option_stock_data 용량 추출 실패: ${JSON.stringify(momosInfo.priceOptions)}`);
  }
  if (momosInfo.priceOptions[1]?.price !== 62000) {
    throw new Error(`Cafe24 option_stock_data 가격 추출 실패: ${JSON.stringify(momosInfo.priceOptions)}`);
  }

  const cafe24AddedPriceHtml = `
    <meta property="product:price:amount" content="14000" />
    <script>
      var option_name_mapper = '용량#$%분쇄도';
      var option_stock_data = '{\\"335\\":{\\"stock_price\\":\\"0.00\\",\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":\\"0.00\\"},\\"334\\":{\\"stock_price\\":\\"14000.00\\",\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":\\"14000.00\\"}}';
    </script>
    <select option_title="용량">
      <option value="335">200g</option>
      <option value="334">500g (+14,000원)</option>
    </select>
  `;
  const cafe24Info = cafe24DetailParser.parseCafe24DetailInfo(cafe24AddedPriceHtml);
  const cafe24Options = cafe24Info.priceOptions || [];
  if (cafe24Options.length !== 2 || cafe24Options[0]?.price !== 14000 || cafe24Options[1]?.price !== 28000) {
    throw new Error(`Cafe24 추가금액 옵션 추출 실패: ${JSON.stringify(cafe24Options)}`);
  }

  const werkLikeHtml = `
    <meta property="product:price:amount" content="18000" />
    <script>
      var option_name_mapper = 'Grind#$%Size#$%종이백';
      var option_stock_data = '{\\"A\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":18000,\\"option_value_orginal\\":[\\"홀빈\\",\\"250g\\",\\"미선택\\"],\\"option_name_original\\":[\\"Grind\\",\\"Size\\",\\"종이백\\"]},\\"B\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":48000,\\"option_value_orginal\\":[\\"홀빈\\",\\"1kg\\",\\"미선택\\"],\\"option_name_original\\":[\\"Grind\\",\\"Size\\",\\"종이백\\"]},\\"C\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":18500,\\"option_value_orginal\\":[\\"에스프레소\\",\\"250g\\",\\"추가\\"],\\"option_name_original\\":[\\"Grind\\",\\"Size\\",\\"종이백\\"]}}';
    </script>
  `;
  const werkInfo = cafe24DetailParser.parseCafe24DetailInfo(werkLikeHtml);
  const werkOptions = werkInfo.priceOptions || [];
  if (werkOptions.length !== 2 || werkOptions[0]?.weight !== 250 || werkOptions[1]?.weight !== 1000) {
    throw new Error(`Werk JSON 옵션 중복 제거 실패: ${JSON.stringify(werkOptions)}`);
  }

  const imwebOptionResponse = String.raw`{"option_html":"<a onclick=\"SITE_SHOP_DETAIL.selectRequireOption('prod',267,'option','210','210g',function(){})\"><strong> 15,000\uc6d0</strong></a><a onclick=\"SITE_SHOP_DETAIL.selectRequireOption('prod',267,'option','500','500g',function(){})\"><strong> 28,000\uc6d0</strong></a>"}`;
  const imwebOptions = cafe24DetailParser.extractImwebPriceOptions(imwebOptionResponse);
  if (imwebOptions.length !== 2 || imwebOptions[0]?.weight !== 210 || imwebOptions[1]?.price !== 28000) {
    throw new Error(`Imweb 동적 옵션 응답 추출 실패: ${JSON.stringify(imwebOptions)}`);
  }

  const omsOptions = cafe24DetailParser.extractImwebOmsPriceOptions({
    data: {
      options: [{
        name: '중량선택',
        value_list: { small: '16g', normal: '200g', bulk: '1kg' },
      }],
      options_detail: [
        { value_code_list: ['small'], price: 20000, status: 'SALE' },
        { value_code_list: ['normal'], price: 22000, status: 'SALE' },
        { value_code_list: ['bulk'], price: 48000, status: 'SOLDOUT' },
      ],
    },
  });
  if (omsOptions.length !== 2 || omsOptions[0]?.weight !== 16 || omsOptions[0]?.price !== 20000 || omsOptions[1]?.weight !== 200) {
    throw new Error(`Imweb OMS 옵션 추출 실패: ${JSON.stringify(omsOptions)}`);
  }
}

function assertMomosDetailPriceOptionsSample(momosAdapter) {
  const detailInfo = cafe24DetailParser.parseCafe24DetailInfo(`
    <meta property="product:price:amount" content="31000" />
    <script>
      var option_name_mapper = '분쇄옵션#$%중량';
      var option_stock_data = '{\\"A\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":31000,\\"option_value_orginal\\":[\\"홀빈\\",\\"200g\\"],\\"option_name_original\\":[\\"분쇄옵션\\",\\"중량\\"]},\\"B\\":{\\"use_soldout\\":\\"F\\",\\"is_selling\\":\\"T\\",\\"option_price\\":62000,\\"option_value_orginal\\":[\\"홀빈\\",\\"500g\\"],\\"option_name_original\\":[\\"분쇄옵션\\",\\"중량\\"]}}';
    </script>
  `);
  const marker = cafe24DetailParser.buildDetailInfoMarker(detailInfo);
  const html = `
    <ul>
      <li id="anchorBoxId_2841">
        ${marker}
        <a href="/product/lot-118/2841/category/42/display/1/"><img src="https://example.com/lot118.jpg" alt="콜롬비아 엘 오브라헤 게이샤 Lot 118" /></a>
        <div class="name">상품명 : 콜롬비아 엘 오브라헤 게이샤 Lot 118</div>
        <span ec-data-price="31000"></span>
        <span>상품간략설명 : 옐로우 플로럴, 감귤류</span>
      </li>
    </ul>
    </div>
  `;
  const [product] = momosAdapter.parseMomosHtmlProducts(html);
  if (!product || product.priceOptions?.length !== 2 || product.priceOptions[1]?.weight !== 500 || product.priceOptions[1]?.price !== 62000) {
    throw new Error(`모모스 상세 용량이 상품으로 전달되지 않았습니다: ${JSON.stringify(product?.priceOptions)}`);
  }

  const imwebHtml = `
    <div class="_shop_item" data-product-properties='{&quot;idx&quot;:2486,&quot;name&quot;:&quot;원두 에스쇼콜라&quot;,&quot;original_price&quot;:15000,&quot;price&quot;:15000,&quot;image_url&quot;:&quot;https://example.com/momos.png&quot;}'>
      ${cafe24DetailParser.buildDetailInfoMarker({ priceOptions: [
        { id: '200-15000', weight: 200, price: 15000, weightLabel: '200g', priceLabel: '15,000원' },
        { id: '500-30000', weight: 500, price: 30000, weightLabel: '500g', priceLabel: '30,000원' },
      ] })}
      <a href="/shop_view/2486"><img src="https://example.com/momos.png" /></a>
    </div>
  `;
  const [imwebProduct] = momosAdapter.parseMomosHtmlProducts(imwebHtml);
  if (!imwebProduct || imwebProduct.productName !== '원두 에스쇼콜라' || imwebProduct.priceOptions?.[1]?.price !== 30000) {
    throw new Error(`모모스 Imweb 목록 파싱 실패: ${JSON.stringify(imwebProduct)}`);
  }

  const grinderHtml = `
    <div class="_shop_item" data-product-properties='{&quot;idx&quot;:3154,&quot;name&quot;:&quot;[추출기구] 펠로우 오드 브루 그라인더 (원두 증정)&quot;,&quot;price&quot;:650000}'></div>
  `;
  if (momosAdapter.parseMomosHtmlProducts(grinderHtml).length !== 0) {
    throw new Error('원두 증정 문구가 있는 추출기구가 모모스 원두로 분류되었습니다.');
  }
}

function assertCafe24DetailDivTableSample() {
  const detailHtml = `
    <div class="product-table-row">
      <div class="single-table-column">Tasting Notes</div>
      <div class="single-table-column">적사과, 오렌지, 캐러멜, 밀크초콜릿</div>
    </div>
    <div class="product-table-row">
      <div class="product-table-column">품종</div>
      <div class="product-table-column">Red Caturra</div>
    </div>
    <div class="product-table-row">
      <div class="product-table-column">농장</div>
      <div class="product-table-column">La Palma</div>
    </div>
    <div class="product-table-row">
      <div class="product-table-column">가공방식</div>
      <div class="product-table-column">Washed (Dry Fermentation)</div>
    </div>
    <div class="product-table-row">
      <div class="product-table-column">지역</div>
      <div class="product-table-column">Tabaconas, San Ignacio</div>
    </div>
  `;
  const info = cafe24DetailParser.parseCafe24DetailInfo(detailHtml);
  if (info.tastingNotes !== '적사과, 오렌지, 캐러멜, 밀크초콜릿') {
    throw new Error(`Cafe24 div 테이블 tastingNotes 수집 실패: ${info.tastingNotes}`);
  }
  if (info.variety !== 'Red Caturra') {
    throw new Error(`Cafe24 div 테이블 variety 수집 실패: ${info.variety}`);
  }
  if (info.farm !== 'La Palma') {
    throw new Error(`Cafe24 div 테이블 farm 수집 실패: ${info.farm}`);
  }
  if (info.process !== 'Washed (Dry Fermentation)') {
    throw new Error(`Cafe24 div 테이블 process 수집 실패: ${info.process}`);
  }
  if (info.region !== 'Tabaconas, San Ignacio') {
    throw new Error(`Cafe24 div 테이블 region 수집 실패: ${info.region}`);
  }
}

function assertCafe24DetailLibreSample() {
  const detailHtml = `
    <div>
      [약배전] 온두라스 CoE 4위 엘 오코테 허니 Honduras CoE 4th El Ocote Honey<br>
      체리, 라벤더, 올리브, 바닐라<br>
      산미 Acidity ●●●●<br>
      단맛 Sweetness ●●○○○<br>
      농장명 : 엘 오코테<br>
      품종 : 파카스<br>
      가공방식 : 허니
    </div>
  `;
  const info = cafe24DetailParser.parseCafe24DetailInfo(detailHtml);
  if (info.tastingNotes !== '체리, 라벤더, 올리브, 바닐라') {
    throw new Error(`Cafe24 Libre 라벨없는 tastingNotes 수집 실패: ${info.tastingNotes}`);
  }
  if (info.farm !== '엘 오코테') {
    throw new Error(`Cafe24 Libre 농장명 수집 실패: ${info.farm}`);
  }
  if (info.tasteScale?.acidity !== 4 || info.tasteScale?.sweetness !== 2 || info.tasteScale?.max !== 5) {
    throw new Error(`Cafe24 Libre 신맛/단맛 막대 수집 실패: ${JSON.stringify(info.tasteScale)}`);
  }
}

function assertCafe24DetailLibreCuppingNoteSample() {
  const detailHtml = '<div>Cupping Note ㅣ 조청, 메이플시럽, 밀크 초콜릿, 크리미 바디</div>';
  const info = cafe24DetailParser.parseCafe24DetailInfo(detailHtml);
  if (info.tastingNotes !== '조청, 메이플시럽, 밀크 초콜릿, 크리미 바디') {
    throw new Error(`Cafe24 Libre Cupping Note 수집 실패: ${info.tastingNotes}`);
  }
  const notes = tastingNoteTools.normalizeTastingNotes(info.tastingNotes, { limit: 5 });
  const expected = ['밀크초콜릿', '메이플시럽', '조청', '크리미'];
  if (expected.some((note) => !notes.includes(note))) {
    throw new Error(`Cafe24 Libre Cupping Note 정규화 실패: ${notes.join(', ')}`);
  }
}

function assertCafe24DetailTasteScaleVariants() {
  const numericInfo = cafe24DetailParser.parseCafe24DetailInfo(`
    <div>
      신맛 2/5 단맛 4/5<br>
      초콜릿, 견과류
    </div>
  `);
  if (numericInfo.tasteScale?.acidity !== 2 || numericInfo.tasteScale?.sweetness !== 4) {
    throw new Error(`Cafe24 숫자형 신맛/단맛 막대 수집 실패: ${JSON.stringify(numericInfo.tasteScale)}`);
  }

  const starInfo = cafe24DetailParser.parseCafe24DetailInfo(`
    <div>
      acidity ★★★★☆<br>
      sweetness ★★☆☆☆<br>
      자스민, 복숭아
    </div>
  `);
  if (starInfo.tasteScale?.acidity !== 4 || starInfo.tasteScale?.sweetness !== 2 || starInfo.tasteScale?.max !== 5) {
    throw new Error(`Cafe24 별표형 신맛/단맛 막대 수집 실패: ${JSON.stringify(starInfo.tasteScale)}`);
  }
}

function assertCafe24Detail502PipeSample() {
  const detailHtml = `
    <div>
      <span><strong>로스팅</strong> | 중강배전</span> <br>
      <span><strong>컵노트</strong> | 토스트, 구운 견과, 초콜릿</span> <br>
      <span><strong>원산지</strong> | 콜롬비아, 케냐, 에티오피아</span>
    </div>
  `;
  const info = cafe24DetailParser.parseCafe24DetailInfo(detailHtml);
  if (info.tastingNotes !== '토스트, 구운 견과, 초콜릿') {
    throw new Error(`Cafe24 502 파이프라인 tastingNotes 수집 실패: ${info.tastingNotes}`);
  }
  if (info.origin !== '콜롬비아, 케냐, 에티오피아') {
    throw new Error(`Cafe24 502 파이프라인 origin 수집 실패: ${info.origin}`);
  }
}

function assertInjectedMarkerPriceSample(cafe24Adapter, configs) {
  const marker = '<span data-beanpick-detail="{&quot;description&quot;:&quot;적립 1,200원&quot;,&quot;ocrText&quot;:&quot;고도 1,700m&quot;}"></span>';
  const html = `
    <ul>
      <li id="anchorBoxId_220">
        ${marker}
        <a href="/product/decaf-colombia-coffee-200g/220/category/91/display/1/"><img src="https://example.com/bean.jpg" alt="Decaf Colombia Coffee 200g" /></a>
        <p class="name"><a>Decaf Colombia Coffee 200g</a></p>
        <span class="price">21,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.namusairo);
  if (product?.price !== 21000) {
    throw new Error(`상세/OCR 내부 숫자를 판매가로 잘못 읽었습니다: ${product?.price || '(없음)'}`);
  }
}

function assertInjectedTasteScaleSample(cafe24Adapter, configs) {
  const marker = cafe24DetailParser.buildDetailInfoMarker({
    tastingNotes: '초콜릿, 견과류',
    tasteScale: { acidity: 2, sweetness: 4, max: 5 },
  });
  const html = `
    <ul>
      <li id="anchorBoxId_7328">
        ${marker}
        <a href="/product/detail.html?product_no=7328&cate_no=47"><img src="https://example.com/vertigo.jpg" alt="[대용량 원두] 버티고 1kg" /></a>
        <p class="name"><a>[대용량 원두] 버티고 1kg</a></p>
        <span class="price">45,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.coffeelibre);
  if (product?.tasteScale?.acidity !== 2 || product?.tasteScale?.sweetness !== 4) {
    throw new Error(`Cafe24 상세 신맛/단맛 막대가 상품에 전달되지 않았습니다: ${JSON.stringify(product?.tasteScale)}`);
  }
}

function assertCafe24KgWeightSample(cafe24Adapter, configs) {
  const html = `
    <ul>
      <li id="anchorBoxId_7328">
        <a href="/product/detail.html?product_no=7328&cate_no=47"><img src="https://example.com/vertigo.jpg" alt="[대용량 원두] 버티고 1kg" /></a>
        <p class="name"><a>[대용량 원두] 버티고 1kg</a></p>
        <span class="price">45,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.coffeelibre);
  if (product?.weight !== 1000) {
    throw new Error(`Cafe24 1kg 상품 용량 수집 실패: ${product?.weight || '(없음)'}`);
  }
}

function assertCafe24DefaultWeightFallback(cafe24Adapter, configs) {
  const html = `
    <ul>
      <li id="anchorBoxId_7330">
        <a href="/product/detail.html?product_no=7330&cate_no=47"><img src="https://example.com/bean.jpg" alt="에티오피아 게이샤" /></a>
        <p class="name"><a>에티오피아 게이샤</a></p>
        <span class="price">22,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.coffeelibre);
  if (product?.weight !== configs.coffeelibre.defaultWeight) {
    throw new Error(`상세보강 실패 시 공식몰 기본 용량 fallback이 동작하지 않습니다: ${product?.weight || '(없음)'}`);
  }
}

function assertCafe24ProcessNamePriority(cafe24Adapter, configs) {
  // 상품명은 내추럴인데 이전 상품의 메타 설명에 워시드가 남아 있는 실제 오류를 재현한다.
  const html = `
    <ul>
      <li id="anchorBoxId_560">
        <a href="/product/ethiopia-buku-saysa-natural/560/category/1/display/2/"><img src="https://example.com/buku.jpg" alt="베르크 에티오피아 구지 부쿠 사이사 내추럴" /></a>
        <p class="name"><a>베르크 에티오피아 구지 부쿠 사이사 내추럴</a></p>
        <ul><li class="desc">WERK ROASTERS | 에콰도르 라 파파야 티피카 메호라도 워시드</li></ul>
        <span class="price">22,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.werk);
  if (product?.process !== 'Natural') {
    throw new Error(`상품명 가공방식 우선순위가 깨졌습니다: ${product?.process || '(없음)'}`);
  }
}

function assertCoffeeLibreSearchLink(cafe24Adapter, configs) {
  const html = `
    <ul>
      <li id="anchorBoxId_7770">
        <a href="/product/detail.html?product_no=7770&cate_no=47&display_group=1"><img src="https://example.com/lucuma.jpg" alt="페루 라 루쿠마" /></a>
        <p class="name"><a>[Roaster's Pick/골드문트] 페루 라 루쿠마</a></p>
        <span class="price">22,000원</span>
      </li>
    </ul>
  `;
  const [product] = cafe24Adapter.parseCafe24Products(html, configs.coffeelibre);
  if (!product) {
    throw new Error('리브레 상품이 카테고리 필터에 걸려 사라졌습니다(검색링크 교체가 필터보다 먼저 적용됨).');
  }
  // 딥링크(product_no) 대신 상품명 검색 링크여야 하고, 대괄호 태그는 제거돼야 한다.
  if (!/\/product\/search\.html\?keyword=/.test(product.productUrl)) {
    throw new Error(`리브레 링크가 검색 URL이 아닙니다: ${product.productUrl}`);
  }
  const keyword = decodeURIComponent((product.productUrl.match(/keyword=([^&]+)/) || [])[1] || '');
  if (keyword.includes('[') || keyword.includes('Roaster')) {
    throw new Error(`검색어에서 대괄호 태그가 제거되지 않았습니다: ${keyword}`);
  }
  if (!keyword.includes('페루 라 루쿠마')) {
    throw new Error(`검색어에 핵심 상품명이 없습니다: ${keyword}`);
  }
}

function assertHellcafeGiftSetExcluded(cafe24Adapter, configs) {
  const html = `
    <ul>
      <li id="anchorBoxId_56">
        <a href="/product/detail.html?product_no=56&cate_no=1&display_group=2"><img src="https://example.com/gift.jpg" alt="원두 200g 선물 세트" /></a>
        <p class="name"><a>원두 200g 선물 세트</a></p>
        <span class="price">14,000원</span>
      </li>
    </ul>
  `;
  const products = cafe24Adapter.parseCafe24Products(html, configs.hellcafe);
  if (products.length !== 0) {
    throw new Error(`헬카페 선물세트가 원두 목록에 포함됐습니다: ${products[0]?.productName || '(이름 없음)'}`);
  }
}

function stripHtml(html = '') {
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#36;/g, '$')
    .replace(/&#8361;/g, '원')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toAbsoluteUrl(url, origin) {
  if (!url) return '';
  if (url.startsWith('http')) return url;
  if (url.startsWith('//')) return `https:${url}`;
  return `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
}

function buildPageUrl(source, pageNumber) {
  if (typeof source.pageUrl === 'function') return source.pageUrl(pageNumber);
  if (pageNumber === 1) return source.sourceUrl;
  const separator = source.sourceUrl.includes('?') ? '&' : '?';
  return `${source.sourceUrl}${separator}page=${pageNumber}`;
}

function extractProductRows(html, source) {
  const origin = new URL(source.sourceUrl).origin;
  const cafe24Rows = [...html.matchAll(/<li\s+id=["']anchorBoxId_([^"']+)["'][\s\S]*?(?=<li\s+id=["']anchorBoxId_|<\/ul>)/gi)]
    .map((match) => {
      const block = match[0];
      const hrefs = [...block.matchAll(/<a[^>]+href=["']([^"']*\/product\/[^"']+)["']/gi)].map((hrefMatch) => hrefMatch[1]);
      const categoryHref = source.categoryNo
        ? hrefs.find((href) => href.includes(`/category/${source.categoryNo}/`) || href.includes(`category/${source.categoryNo}`) || href.includes(`cate_no=${source.categoryNo}`))
        : hrefs[0];
      const nameHtml = block.match(/<p[^>]+class=["'][^"']*\bname\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)?.[1]
        || block.match(/<(?:strong|h4|div)[^>]+class=["'][^"']*\bname\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:strong|h4|div)>/i)?.[1]
        || '';
      const name = stripHtml(nameHtml)
        .replace(/^Product Name\s*:\s*/i, '')
        .replace(/^[^:]{1,12}:\s*/, '')
        .trim() || stripHtml(block.match(/<img[^>]+alt=["']([^"']+)["']/i)?.[1] || '').trim();

      return {
        productNo: match[1],
        name,
        productUrl: toAbsoluteUrl(categoryHref || hrefs[0] || '', origin),
        isInCategory: !source.categoryNo || Boolean(categoryHref),
      };
    });

  if (cafe24Rows.length > 0) {
    return cafe24Rows.filter((row) => row.name.length > 0);
  }

  return [...html.matchAll(/<div\b[^>]*class=["'][^"']*\b_shop_item\b[^"']*["'][^>]*data-product-properties=(["'])([\s\S]*?)\1[^>]*>/gi)]
    .map((match) => {
      const properties = JSON.parse(stripHtml(match[2]));
      return {
        productNo: String(properties.idx || properties.code || ''),
        name: String(properties.name || ''),
        productUrl: `${source.sourceUrl}?idx=${properties.idx || ''}`,
        isInCategory: true,
      };
    })
    .filter((row) => row.name.length > 0);
}
function productId(sourceId, row) {
  return `${sourceId}-${row.productNo || row.name}`.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-');
}

function uniqueRows(rows, sourceId) {
  const seen = new Set();
  return rows.filter((row) => {
    const id = productId(sourceId, row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function explainExclusion(row, config, source) {
  if (!row.isInCategory) return '카테고리 밖';

  const name = row.name.toLowerCase();
  const blockedWords = [...GENERIC_BLOCKED_WORDS, ...(SOURCE_BLOCKED_WORDS[source.sourceId] || []), ...(config?.blockedWords || [])];
  const blockedWord = blockedWords.find((word) => name.includes(word.toLowerCase()));
  return blockedWord ? `제외어: ${blockedWord}` : '원두 규칙 미통과';
}

function getCookieHeader(headers) {
  return String(headers.get('set-cookie') || '')
    .split(/,(?=\s*[^;]+?=)/)
    .map((cookie) => cookie.split(';')[0])
    .filter(Boolean)
    .join('; ');
}

function extractCsrfToken(html) {
  return html.match(/<meta\s+name=["']csrf-token["']\s+content=["']([^"']+)["']/i)?.[1]
    || html.match(/window\.CSRF_TOKEN\s*=\s*["']([^"']+)["']/i)?.[1]
    || '';
}

async function fetchCategoryPages(source) {
  const pages = [];
  const signatures = new Set();
  const maxPages = source.maxPages || (source.categoryNo ? MAX_CATEGORY_PAGES : 1);

  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    const url = buildPageUrl(source, pageNumber);
    const response = await fetch(url, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'BeanPick/0.1 official mall test',
        Referer: source.sourceUrl,
      },
    });

    if (!response.ok) continue;

    const text = await response.text();
    const trimmed = text.trim();
    const page = { url, html: trimmed.startsWith('{') ? String(JSON.parse(trimmed).html || '') : text };
    const signature = extractProductRows(page.html, source)
      .filter((row) => row.isInCategory)
      .map((row) => row.productNo)
      .join(',');

    if (pageNumber > 1 && (!signature || signatures.has(signature))) break;

    pages.push(page);
    signatures.add(signature);
  }

  if (source.verifyStockFromDetail) {
    return await enrichPagesWithDetailStock(pages, source);
  }
  return pages;
}

async function fetchDetailHtml(url, referer) {
  const response = await fetch(url, {
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent': 'BeanPick/0.1 official mall test',
      Referer: referer,
    },
  });
  if (!response.ok) return null;
  return await response.text();
}

async function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function injectDetailMarkerForTest(html, productNo, info) {
  if (!info) return html;
  const marker = cafe24DetailParser.buildDetailInfoMarker(info);
  const re = new RegExp(`(<li\\s+id=["']anchorBoxId_${productNo}["'][^>]*>)`, 'i');
  return html.replace(re, (match) => `${match}${marker}`);
}

async function assertCafe24DetailRetry() {
  let calls = 0;
  const delays = [];
  const result = await cafe24DetailParser.fetchCafe24DetailWithRetry(
    async () => {
      calls += 1;
      return calls === 1 ? null : { html: '<html>ok</html>' };
    },
    'https://example.com/product/1',
    'https://example.com',
    {
      retryDelayMs: 1000,
      delayFn: async (ms) => { delays.push(ms); },
    },
  );

  if (calls !== 2 || delays[0] !== 1000 || !result?.html) {
    throw new Error(`Cafe24 상세 1회 재시도 실패: calls=${calls}, delays=${delays.join(',')}`);
  }
}

async function enrichPagesWithDetailStock(pages, source) {
  const origin = source.detailOrigin || new URL(source.sourceUrl).origin;
  const enriched = [];
  for (const page of pages) {
    const items = stockStatusTools.extractCafe24ListItemLinks(page.html, origin);
    if (items.length === 0) {
      enriched.push(page);
      continue;
    }
    const stockMap = new Map();
    const infoMap = new Map();
    let cursor = 0;
    const concurrency = Math.min(5, items.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < items.length) {
        const myIndex = cursor;
        cursor += 1;
        const { productNo, detailUrl } = items[myIndex];
        try {
          const html = await fetchDetailHtml(detailUrl, source.sourceUrl);
          if (html != null) {
            stockMap.set(productNo, stockStatusTools.isSoldOutFromHtml(html));
            infoMap.set(productNo, cafe24DetailParser.parseCafe24DetailInfo(html));
          }
        } catch {
          // 상세 페이지를 못 받으면 목록 표시 유지.
        }
        await delay(100);
      }
    });
    await Promise.all(workers);
    let nextHtml = stockStatusTools.stripCafe24FalseSoldOutMarkup(page.html, stockMap);
    for (const [productNo, detailInfo] of infoMap.entries()) {
      nextHtml = injectDetailMarkerForTest(nextHtml, productNo, detailInfo);
    }
    enriched.push({ ...page, html: nextHtml });
  }
  return enriched;
}

async function fetchTerarosaRows(source) {
  const pageResponse = await fetch(source.sourceUrl, {
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'User-Agent': 'BeanPick/0.1 official mall test',
    },
  });
  const html = await pageResponse.text();
  const cookie = getCookieHeader(pageResponse.headers);
  const csrfToken = extractCsrfToken(html);
  const rows = [];
  let totalPages = 1;

  for (let pageNumber = 1; pageNumber <= totalPages && pageNumber <= MAX_CATEGORY_PAGES; pageNumber += 1) {
    const response = await fetch(source.apiUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': 'BeanPick/0.1 official mall test',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: source.sourceUrl,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(csrfToken ? { 'X-CSRF-TOKEN': csrfToken } : {}),
      },
      body: new URLSearchParams({
        Category: source.categoryNo,
        OrderBy: '',
        SearchText: '',
        Event: '',
        rmin: '',
        rmax: '',
        sub: '',
        gubun: 'product-list',
        GotoPage: String(pageNumber),
        PageSize: String(source.pageSize),
      }),
    });
    const json = await response.json();
    const pageRows = Array.isArray(json?.rows) ? json.rows : [];
    if (pageRows.length === 0) break;

    const pageCount = Number(pageRows[0]?.totalpage || totalPages);
    if (Number.isFinite(pageCount) && pageCount > 0) totalPages = pageCount;
    rows.push(...pageRows);
  }

  return rows;
}

// 공식몰 상세 이미지 OCR 대상 선택: 아임웹 본문(fr-) 이미지와, 주소에 cafe24가 들어간 카페24 본문 이미지도 골라야 한다.
function assertDetailContentImageSelection() {
  const imwebHtml = `
    <img src="https://cdn.imweb.me/upload/S2017/banner.png" alt="배너">
    <img class="fr-dib" src="https://cdn.imweb.me/upload/S2026/note1.png" alt="본문">
    <img src="https://cdn.imweb.me/upload/S2017/a.png" class="fr-fil fr-dib">
    <img class="fr-dib" src="//cdn-optimized.imweb.me/upload/S2026/b.png?w=1024">
    <img class="thumb" src="https://cdn.imweb.me/upload/S2026/other-product.png">`;
  const imweb = cafe24DetailParser.extractDetailContentImageUrls(imwebHtml);
  if (imweb.join('|') !== 'https://cdn.imweb.me/upload/S2026/note1.png|https://cdn.imweb.me/upload/S2017/a.png|//cdn-optimized.imweb.me/upload/S2026/b.png?w=1024') {
    throw new Error(`아임웹 본문 이미지만 골라야 합니다: ${JSON.stringify(imweb)}`);
  }
  const cafe24Html = `
    <img src="https://img.echosting.cafe24.com/skin/base/icon.png">
    <img ec-data-src="/ec/coffee/bean/intro.png">
    <img ec-data-src="/ec/coffee/bean/olddog_200g_cafe24.png">
    <img src="https://ecimg.cafe24img.com/pg1/aery/web/upload/NNEditor/20261002/detail.jpg">`;
  const cafe24 = cafe24DetailParser.extractDetailContentImageUrls(cafe24Html);
  if (!cafe24.includes('/ec/coffee/bean/olddog_200g_cafe24.png') || !cafe24.some((url) => url.includes('NNEditor/20261002/detail.jpg'))
    || cafe24.some((url) => url.includes('echosting'))) {
    throw new Error(`카페24 본문 이미지는 주소에 cafe24가 있어도 고르고 스킨 공용 그림은 빼야 합니다: ${JSON.stringify(cafe24)}`);
  }
  const many = cafe24DetailParser.extractDetailContentImageUrls(
    Array.from({ length: 9 }, (_, index) => `<img class="fr-dib" src="https://cdn.imweb.me/upload/S1/${index}.png">`).join(''),
  );
  if (many.length !== 6) throw new Error(`본문 이미지는 최대 6장까지만 골라야 합니다: ${many.length}`);
}

async function main() {
  assertDetailContentImageSelection();
  assertStockStatusSamples();
  await assertCafe24DetailRetry();

  const momosAdapter = loadTsModule('src/services/adapters/momosOfficialAdapter.ts');
  const cafe24Adapter = loadTsModule('src/services/adapters/cafe24OfficialAdapter.ts');
  const terarosaAdapter = loadTsModule('src/services/adapters/terarosaOfficialAdapter.ts');
  const { OFFICIAL_MALL_CONFIGS } = loadTsModule('src/services/adapters/officialMallConfigs.ts');
  let failed = false;

  assertCenterCoffeeOcrSample(cafe24Adapter, OFFICIAL_MALL_CONFIGS.centercoffee);
  assertTerarosaPromoNoteSample(terarosaAdapter);
  assertOriginalPriceSamples(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertCafe24DetailWeightSample();
  assertCafe24DetailPriceOptionsSamples();
  assertMomosDetailPriceOptionsSample(momosAdapter);
  assertCafe24DetailDivTableSample();
  assertCafe24DetailLibreSample();
  assertCafe24DetailLibreCuppingNoteSample();
  assertCafe24DetailTasteScaleVariants();
  assertCafe24Detail502PipeSample();
  assertInjectedMarkerPriceSample(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertInjectedTasteScaleSample(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertCafe24KgWeightSample(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertCafe24DefaultWeightFallback(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertCafe24ProcessNamePriority(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertCoffeeLibreSearchLink(cafe24Adapter, OFFICIAL_MALL_CONFIGS);
  assertHellcafeGiftSetExcluded(cafe24Adapter, OFFICIAL_MALL_CONFIGS);

  for (const [sourceId, source] of Object.entries(SOURCES)) {
    source.sourceId = sourceId;
    let pageCount = 0;
    let rawRows = [];
    let products = [];

    if (source.type === 'terarosaApi') {
      const rows = await fetchTerarosaRows(source);
      pageCount = Math.max(...rows.map((row) => Number(row.totalpage || 1)), 1);
      rawRows = rows.map((row) => ({
        productNo: String(row.itemkey || ''),
        name: String(row.itemname || ''),
        productUrl: row.itemkey ? `https://www.terarosa.com/product/detail/?ItemCode=${row.itemkey}` : source.sourceUrl,
        isInCategory: true,
      })).filter((row) => row.name.length > 0);
      products = terarosaAdapter.normalizeTerarosaApiRows(rows);
    } else {
      const pages = await fetchCategoryPages(source);
      pageCount = pages.length;
      rawRows = uniqueRows(
        pages.flatMap((page) => extractProductRows(page.html, source)).filter((row) => row.isInCategory),
        sourceId,
      );
      products = sourceId === 'momos'
        ? momosAdapter.normalizeMomosPages(pages)
        : cafe24Adapter.normalizeCafe24Pages(pages, OFFICIAL_MALL_CONFIGS[sourceId]);
    }

    const loadedIds = new Set(products.map((product) => product.id));
    const excludedRows = rawRows.filter((row) => !loadedIds.has(productId(sourceId, row)));
    const availableCount = products.filter((product) => !product.isSoldOut).length;
    const soldOutCount = products.filter((product) => product.isSoldOut).length;
    const discountCount = products.filter((product) => {
      const originalPrice = Number(product.originalPrice || 0);
      const price = Number(product.price || 0);
      return originalPrice > price && price > 0 && ((originalPrice - price) / originalPrice) >= 0.2;
    }).length;

    if (rawRows.length > 0 && products.length === 0) failed = true;

    console.log(`\n[${source.label}]`);
    console.log(`pages ${pageCount} / found ${rawRows.length} / beanpick ${products.length} / available ${availableCount} / soldout ${soldOutCount} / discount20 ${discountCount} / excluded ${excludedRows.length}`);

    if (excludedRows.length > 0) {
      excludedRows.slice(0, 12).forEach((row) => {
        console.log(`- 제외: ${row.name} (${explainExclusion(row, OFFICIAL_MALL_CONFIGS[sourceId], source)})`);
      });
    }
  }

  if (failed) {
    throw new Error('At least one official mall had visible products but loaded 0 beans.');
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
