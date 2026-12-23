// fetch의 자동 이동은 중간에 받은 쿠키를 이어 보내지 않는다. 첫 접속을 다른 도메인의 로그인 확인 주소로
// 돌렸다가 쿠키를 심어 되돌려 보내는 사이트(테라로사, 2026-12-21~)에서는 같은 곳을 끝없이 돈다.
// 그래서 이동을 직접 따라가며, 쿠키는 준 호스트에만 되돌려 보낸다.
async function fetchFollowingCookies(url, { timeoutMs = 5000, maxRedirects = 10, headers = {}, fetchImpl = fetch } = {}) {
  const jar = new Map();
  let current = url;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const { host } = new URL(current);
    if (!jar.has(host)) jar.set(host, new Map());
    const cookies = jar.get(host);
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(current, {
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
        redirect: 'manual',
        signal: controller.signal,
      });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(';')[0];
        const at = pair.indexOf('=');
        if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
      // 본문 읽기까지 타이머 보호 안에 둔다.
      const text = await response.text();
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) {
        return {
          ok: response.ok,
          status: response.status,
          url: current,
          text,
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        };
      }
      current = new URL(location, current).href;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw new Error(`이동이 ${maxRedirects}회를 넘었습니다`);
}

module.exports = { fetchFollowingCookies };
