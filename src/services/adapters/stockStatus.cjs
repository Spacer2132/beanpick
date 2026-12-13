const { isSoldOutFromHtml, stripHiddenStockMarkup } = require('./stockStatus.js');

function extractCafe24ListItemLinks(html, origin) {
  const blocks = [...String(html || '').matchAll(/<li\s+id=["']anchorBoxId_([^"']+)["'][\s\S]*?(?=<li\s+id=["']anchorBoxId_|<\/ul>)/gi)];
  const seen = new Set();
  const items = [];
  for (const match of blocks) {
    const productNo = match[1];
    if (seen.has(productNo)) continue;
    const block = match[0];
    const href = block.match(/<a[^>]+href=["']([^"']*\/product\/[^"']+)["']/i)?.[1] || '';
    if (!href) continue;
    const detailUrl = href.startsWith('http')
      ? href
      : href.startsWith('//')
        ? `https:${href}`
        : `${origin}${href.startsWith('/') ? '' : '/'}${href}`;
    items.push({ productNo, detailUrl });
    seen.add(productNo);
  }
  return items;
}

function stripCafe24FalseSoldOutMarkup(html, soldOutByProductNo) {
  if (!html) return html;
  const map = soldOutByProductNo instanceof Map
    ? soldOutByProductNo
    : new Map(Object.entries(soldOutByProductNo || {}));
  return String(html).replace(
    /(<li\s+id=["']anchorBoxId_([^"']+)["'][\s\S]*?)(?=<li\s+id=["']anchorBoxId_|<\/ul>)/gi,
    (block, _prefix, productNo) => {
      if (!map.has(productNo)) return block;
      if (map.get(productNo) === true) return block;
      return block.replace(/<div\s+class=["']sold["'][^>]*>[\s\S]*?<\/div>/i, '<!-- soldout-stripped -->');
    },
  );
}

module.exports = {
  isSoldOutFromHtml,
  stripHiddenStockMarkup,
  extractCafe24ListItemLinks,
  stripCafe24FalseSoldOutMarkup,
};
