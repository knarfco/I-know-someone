// Safe remote fetching for the operator tools (spec section 11): HTTP/HTTPS only, standard ports only,
// private / loopback / link-local / reserved addresses refused (checked on every redirect hop),
// response size capped, timeouts enforced, fetched content treated as untrusted data.
const dns = require('dns').promises;
const net = require('net');

const UA = 'FutureProofAuditBot/2.0 (+mechanical audit tool)';
const MAX_BYTES = 1500000;

function ipv4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Private(ip);
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    if (s.startsWith('::ffff:')) { const tail = s.slice(7); return net.isIP(tail) === 4 ? ipv4Private(tail) : true; }
    return /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith('ff') || s.startsWith('2001:db8');
  }
  return true;
}

async function assertPublicUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw new Error('not a valid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http and https are allowed');
  if (process.env.CORXIT_TEST_ALLOW_LOCAL === '1') return url; // local test runs only; never set in production
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('only standard ports 80 and 443 are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('private host names are not allowed');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('private or reserved addresses are not allowed'); return url; }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true }); } catch { throw new Error('host name could not be resolved'); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('host resolves to a private or reserved address');
  return url;
}

// One fetch, following up to 6 redirects by hand so every hop is validated and recorded.
async function safeFetch(startUrl, { timeout = 4500, ua = UA, accept = 'text/html,application/xhtml+xml,*/*;q=0.8', maxBytes = MAX_BYTES } = {}) {
  const chain = [];
  let current = startUrl;
  for (let hop = 0; hop <= 6; hop++) {
    try { await assertPublicUrl(current); } catch (e) { return { ok: false, error: e.message, chain, url: current }; }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    let res;
    try {
      res = await fetch(current, { redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': ua, Accept: accept } });
    } catch (e) {
      clearTimeout(t);
      return { ok: false, error: e.name === 'AbortError' ? `timed out after ${timeout} ms` : e.message, chain, url: current };
    }
    chain.push({ url: current, status: res.status });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      clearTimeout(t);
      let next;
      try { next = new URL(res.headers.get('location'), current).toString(); } catch { return { ok: false, error: 'bad redirect target', chain, url: current }; }
      if (chain.some((c) => c.url === next)) return { ok: false, error: 'redirect loop', loop: true, chain, url: next };
      current = next;
      continue;
    }
    let text = '';
    try {
      const reader = res.body && res.body.getReader ? res.body.getReader() : null;
      if (reader) {
        const parts = []; let size = 0;
        for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; parts.push(value); if (size > maxBytes) { try { await reader.cancel(); } catch {} break; } }
        text = Buffer.concat(parts.map((p) => Buffer.from(p))).toString('utf8').slice(0, maxBytes);
      } else { text = (await res.text()).slice(0, maxBytes); }
    } catch (e) { clearTimeout(t); return { ok: false, error: e.message, chain, url: current, status: res.status }; }
    clearTimeout(t);
    const headers = {}; res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return { ok: true, status: res.status, url: current, chain, headers, text };
  }
  return { ok: false, error: 'too many redirects', chain, url: current };
}

module.exports = { safeFetch, assertPublicUrl, isPrivateIp, UA };
