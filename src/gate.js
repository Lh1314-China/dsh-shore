/**
 * 集中入口栅栏：Host 白名单（防 DNS rebinding）+ Origin 同宿主 + Sec-Fetch-Site。
 * 不读 X-Forwarded-For 做"可信来源"判断：所有请求先过这一关。
 */
export function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${String(hostHeader)}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function createGate({ port = 0, lanIps = () => [], getTunnelHosts = () => [], extraHosts = [] }) {
  function allowedHost(hostHeader) {
    const hostname = hostnameOf(hostHeader);
    if (!hostname) return false;
    const names = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    for (const ip of lanIps() || []) names.add(String(ip).toLowerCase());
    for (const h of getTunnelHosts() || []) names.add(String(h).toLowerCase());
    for (const h of extraHosts || []) names.add(String(h).toLowerCase());
    return names.has(hostname);
  }

  /** @returns {{ ok: boolean, reason?: string }} */
  function check(req) {
    const host = String(req.headers.host || '');
    if (!allowedHost(host)) return { ok: false, reason: 'host' };
    const hostLc = host.toLowerCase();
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try { originHost = new URL(String(origin)).host.toLowerCase(); } catch { return { ok: false, reason: 'origin' }; }
      if (originHost !== hostLc) return { ok: false, reason: 'origin' };
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') return { ok: false, reason: 'sec-fetch-site' };
    return { ok: true };
  }

  return { check, allowedHost };
}
