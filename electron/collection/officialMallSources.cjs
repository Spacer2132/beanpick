const { officialMallInfo } = require('../../src/data/roasteries.mjs');

function pageInfo(id) {
  const info = officialMallInfo(id);
  return { ...info, detailOrigin: new URL(info.sourceUrl).origin };
}

function cafe24(id) {
  return { ...pageInfo(id), platform: 'cafe24', verifyStockFromDetail: true };
}

const OFFICIAL_MALL_PAGE_CONFIGS = {
  fritz: cafe24('fritz'),
  namusairo: cafe24('namusairo'),
  coffeelibre: cafe24('coffeelibre'),
  werk: cafe24('werk'),
  deepbluelake: cafe24('deepbluelake'),
  hellcafe: cafe24('hellcafe'),
  cafedoan: {
    ...pageInfo('cafedoan'),
    platform: 'imweb',
    parser: 'imweb',
    maxPages: 12,
    pageSize: 9,
    verifyStockFromDetail: true,
    pageUrl(pageNumber) {
      return pageNumber === 1 ? this.sourceUrl : this.sourceUrl + '?page=' + pageNumber + '&sort=recent';
    },
    sourceId: 'cafedoan',
  },
  centercoffee: {
    ...pageInfo('centercoffee'),
    platform: 'imweb',
    maxPages: 2,
    pageSize: 12,
    verifyStockFromDetail: true,
    pageUrl(pageNumber) {
      if (pageNumber === 1) return this.sourceUrl;
      return `https://www.centercoffee.co.kr/ajax/get_shop_list_view.cm?page=${pageNumber}&pagesize=12&category=s20190728fa16756cae2c6&sort=recent&menu_url=%2F67%2F`;
    },
    sourceId: 'centercoffee',
  },
  coffee502: cafe24('coffee502'),
};

module.exports = { OFFICIAL_MALL_PAGE_CONFIGS };
