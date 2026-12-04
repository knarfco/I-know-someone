// Deeper findability assessment, Levels 1 and 2 (public data only, no accounts, no paid services).
// Reuses nothing from the original 9-check audit and does not change it: that tool still lives in api/audit.js.
// Never treats a timeout, block or missing data as proof of absence: those are reported as UNKNOWN / BLOCKED / ERROR.
const cheerio = require('cheerio');
const { safeFetch, assertPublicUrl, UA } = require('./_safe');
const D = require('./_deep_checks');

const BUDGET_MS = 15000;
const CRAWL_MAX = 12;

const F = (id, level, name, verdict, severity, evidence, remediation) => ({ id, level, name, verdict, severity, evidence, remediation: remediation || '' });

async function sitemapUrls(origin, listed, deadline) {
  const cands = [...new Set([...(listed || []), `${origin}/sitemap.xml`])].slice(0, 3);
  const out = new Set(); const notes = [];
  for (const sm of cands) {
    if (Date.now() > deadline) { notes.push('time budget reached'); break; }
    const r = await safeFetch(sm, { timeout: 2500, accept: 'application/xml,text/xml,*/*', maxBytes: 600000 });
    if (!r.ok || r.status !== 200) { notes.push(`${sm}: ${r.ok ? 'HTTP ' + r.status : r.error}`); continue; }
    const $ = cheerio.load(r.text, { xmlMode: true });
    const locs = $('loc').map((i, e) => $(e).text().trim()).get();
    if ($('sitemapindex').length) {
      for (const child of locs.slice(0, 3)) {
        if (Date.now() > deadline) break;
        const c = await safeFetch(child, { timeout: 2500, accept: 'application/xml,text/xml,*/*', maxBytes: 600000 });
        if (c.ok && c.status === 200) cheerio.load(c.text, { xmlMode: true })('loc').each((i, e) => out.add(cheerio.load(c.text, { xmlMode: true })(e).text().trim()));
      }
    } else locs.forEach((l) => out.add(l));
    if (out.size) { notes.push(`${sm}: ${out.size} address(es)`); break; }
  }
  return { urls: [...out], notes };
}

async function osmLookup(addr) {
  if (!addr) return null;
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 3000);
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(addr), { signal: ctrl.signal, headers: { 'User-Agent': 'FutureProofAudit/2.0 (operator tool; low volume)' } });
    clearTimeout(t);
    if (!r.ok) return { status: 'UNKNOWN', note: `OpenStreetMap lookup returned HTTP ${r.status}` };
    const j = await r.json();
    return j.length ? { status: 'PASS', note: `Address resolves on OpenStreetMap: ${j[0].display_name}` } : { status: 'UNKNOWN', note: 'OpenStreetMap did not find this exact address. That is not a defect; it only means the address is not in that free map.' };
  } catch (e) { return { status: 'UNKNOWN', note: `OpenStreetMap lookup did not complete (${e.name === 'AbortError' ? 'timed out' : e.message}).` }; }
}

async function assess(rawUrl) {
  const started = Date.now(); const deadline = started + BUDGET_MS;
  const url = (await assertPublicUrl(rawUrl)).toString();
  const origin = new URL(url).origin;
  const page = await safeFetch(url, { timeout: 5000 });
  const base = { url, dateChecked: new Date().toISOString(), method: 'Raw HTML fetched server-side; the page was not rendered in a browser. Public data only.', ruleSet: 'CORXIT deep check v1 (Levels 1-2)' };
  if (!page.ok) {
    return { ...base, httpStatus: page.status || null, error: page.error, redirectChain: page.chain,
      findings: [F('fetch', 1, 'Fetching the page', page.loop ? 'FAIL' : 'ERROR', 'high', `Could not fetch the page: ${page.error}. This is reported as a failed test, not as proof the page is absent.`, page.loop ? 'Fix the redirect loop.' : '')],
      coverage: { pagesChecked: 0, note: 'Nothing else could be tested.' } };
  }
  const a = D.analyzePage({ requestedUrl: url, finalUrl: page.url, status: page.status, chain: page.chain, headers: page.headers, html: page.text });
  const findings = [...a.findings];
  const $ = a.facts.$;
  const path = new URL(page.url).pathname || '/';

  // Stage A runs in parallel: robots.txt, simulated crawler visits, and a bounded crawl of internal links
  const links = new Map();
  $('a[href]').each((i, el) => { const h = $(el).attr('href') || ''; if (/^(mailto:|tel:|sms:|javascript:|#)/i.test(h)) return; try { const u = new URL(h, page.url); u.hash = ''; if (u.origin === origin && !/\.(pdf|jpg|jpeg|png|gif|webp|svg|zip|mp4|css|js)$/i.test(u.pathname)) links.set(u.toString(), 1); } catch {} });
  links.delete(page.url);
  const queue = [...links.keys()].slice(0, CRAWL_MAX);
  const crawled = [];
  const crawlJob = (async () => {
    let idx = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (idx < queue.length && Date.now() < deadline - 1500) {
        const u = queue[idx++];
        const r = await safeFetch(u, { timeout: 4000, maxBytes: 400000 });
        if (!r.ok) { crawled.push({ url: u, error: r.error }); continue; }
        const c$ = cheerio.load(r.text);
        crawled.push({ url: u, status: r.status, finalUrl: r.url, hops: r.chain.length - 1, title: (c$('title').first().text() || '').replace(/\s+/g, ' ').trim(), h1s: c$('h1').length, canonical: c$('link[rel="canonical"]').attr('href') || '', noindex: /noindex/i.test((c$('meta[name="robots"]').attr('content') || '') + ' ' + (r.headers['x-robots-tag'] || '')), $: c$, text: D.visibleText(c$), org: null });
      }
    }));
  })();
  const simJob = Promise.all([['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'], ['GPTBot', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.1; +https://openai.com/gptbot)'], ['ClaudeBot', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)']].map(async ([agent, uaStr]) => {
    const r = await safeFetch(page.url, { timeout: 5000, ua: uaStr, maxBytes: 20000 });
    return { agent, result: r.ok ? `HTTP ${r.status}` : r.error, ok: r.ok && r.status === 200, timedOut: !r.ok && /timed out/.test(r.error || '') };
  }));
  const [rob, sims] = await Promise.all([safeFetch(origin + '/robots.txt', { timeout: 4000, accept: 'text/plain,*/*', maxBytes: 300000 }), simJob, crawlJob]);
  let parsed = { groups: [], sitemaps: [] }; let robotsNote;
  if (rob.ok && rob.status === 200) { parsed = D.parseRobots(rob.text); robotsNote = `robots.txt found (${rob.text.split('\n').length} lines).`; }
  else if (rob.ok && rob.status === 404) robotsNote = 'No robots.txt (404): nothing is blocked by it.';
  else robotsNote = `robots.txt could not be read (${rob.ok ? 'HTTP ' + rob.status : rob.error}).`;
  const crawlers = D.CRAWLERS.map((c) => ({ ...c, ...(rob.ok && rob.status === 200 ? D.robotsFor(parsed.groups, c.agent, path) : { declared: rob.ok && rob.status === 404 ? 'no rule' : 'unknown', via: '' }) }));
  const blockedDecl = crawlers.filter((c) => c.declared === 'blocked');
  crawlers.forEach((c) => { const s = sims.find((x) => x.agent === c.agent); if (s) c.fetchTest = s.result; });
  findings.push(F('robots_named', 1, 'robots.txt rules for named crawlers', !rob.ok ? 'UNKNOWN' : blockedDecl.length ? 'FAIL' : 'PASS', blockedDecl.length ? 'high' : 'low', `${robotsNote} ${blockedDecl.length ? 'Blocked for this page: ' + blockedDecl.map((c) => `${c.agent} (${c.rule})`).join(', ') + '.' : 'No named crawler is disallowed from this page.'} An allow rule shows permission only; it does not prove a crawler visits or indexes the page.`, blockedDecl.length ? 'Remove the Disallow rule for any crawler you want to find the page.' : ''));
  const refused = sims.filter((s) => /HTTP (401|403|406|429|503)/.test(s.result));
  const slow = sims.filter((s) => s.timedOut);
  findings.push(F('crawler_fetch', 1, 'Pages open for simulated crawler visits', refused.length ? 'WARNING' : slow.length ? 'WARNING' : 'PASS', refused.length || slow.length ? 'medium' : 'low', `Simulated by user-agent name only: ${sims.map((s) => `${s.agent}: ${s.result}`).join('; ')}. Protection that verifies crawlers by network address is not tested here.${slow.length ? ' A time-out is not proof of blocking (it can also be a slow or busy server), so run it again before drawing a conclusion.' : ''}`, refused.length ? 'The site answers some crawler names with a refusal. If a firewall or bot protection is on, make sure the crawlers you want are allowed.' : slow.length ? 'If it times out again for AI crawler names but not for a normal browser, a firewall or bot protection may be dropping them.' : ''));

  // Stage B: sitemap (needs robots.txt) and the free map lookup run together
  const smJob = sitemapUrls(origin, parsed.sitemaps, deadline + 3000);
  const sm = await smJob;
  const inMap = sm.urls.some((u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, '') === new URL(page.url).origin + new URL(page.url).pathname.replace(/\/$/, ''); } catch { return false; } });
  findings.push(F('sitemap', 1, 'Sitemap', sm.urls.length === 0 ? 'WARNING' : inMap ? 'PASS' : 'WARNING', 'medium', sm.urls.length ? `${sm.urls.length} address(es) listed (${sm.notes.join('; ')}). This page ${inMap ? 'is' : 'is not'} in the list.` : `No sitemap found (${sm.notes.join('; ') || 'not checked'}).`, sm.urls.length === 0 ? 'Publish /sitemap.xml and list it in robots.txt.' : inMap ? '' : 'Add this page to the sitemap if it should be found.'));

  const okPages = crawled.filter((c) => c.status === 200);
  const broken = crawled.filter((c) => c.error || (c.status && c.status >= 400));
  const redirected = crawled.filter((c) => c.hops > 0 && c.status === 200);
  const noidx = okPages.filter((c) => c.noindex);
  const titles = {}; okPages.forEach((c) => { if (c.title) (titles[c.title] = titles[c.title] || []).push(c.url); });
  const dupTitles = Object.entries(titles).filter(([, v]) => v.length > 1);
  const found = links.size; const coverage = { pagesChecked: crawled.length + 1, linksFound: found, note: crawled.length < found ? `Checked ${crawled.length} of ${found} internal links found on the page (bounded to ${CRAWL_MAX} links and a time limit). Pages not checked are not assumed fine or broken.` : `Checked all ${crawled.length} internal link(s) found on the page.` };
  if (found === 0) findings.push(F('crawl_links', 1, 'Internal links', 'WARNING', 'medium', 'The raw HTML has no internal links to follow. Crawlers that do not run JavaScript would find no other pages from here.', 'Link to the business\'s other pages with normal <a href> links.'));
  else if (crawled.length === 0) findings.push(F('broken_links', 1, 'Broken internal links', 'UNKNOWN', 'medium', `${found} internal link(s) found, but none could be checked in the time available. Nothing is concluded about them.`, 'Run the check again.'));
  else {
    findings.push(F('broken_links', 1, 'Broken internal links', broken.length ? 'FAIL' : 'PASS', broken.length ? 'high' : 'low', broken.length ? `${broken.length} of ${crawled.length} checked: ${broken.slice(0, 6).map((b) => `${b.url} (${b.error || 'HTTP ' + b.status})`).join('; ')}. A time-out is a failed test, not proof the page is gone.` : `All ${crawled.length} checked internal link(s) answered. ${coverage.note}`, broken.length ? 'Fix or remove the links that fail.' : ''));
    if (redirected.length) findings.push(F('link_redirects', 1, 'Internal links that redirect', 'WARNING', 'low', `${redirected.length} checked link(s) redirect: ${redirected.slice(0, 4).map((r) => `${r.url} → ${r.finalUrl}`).join('; ')}`, 'Link straight to the final address.'));
    if (noidx.length) findings.push(F('linked_noindex', 1, 'Linked pages set to noindex', 'WARNING', 'medium', `${noidx.length} linked page(s) tell search engines not to index them: ${noidx.slice(0, 4).map((r) => r.url).join('; ')}. This may be intended (checkout, thank-you pages).`, ''));
    if (dupTitles.length) findings.push(F('dup_titles', 1, 'Duplicate page titles', 'WARNING', 'low', `Same title on several pages: ${dupTitles.slice(0, 3).map(([t, v]) => `"${t}" (${v.length} pages)`).join('; ')}`, 'Give each page its own title.'));
  }

  // Level 2 identity across this page and the pages we could read
  const idPages = [{ url: page.url, $, text: a.facts.text, org: a.facts.org, h1: a.facts.h1, ogSite: a.facts.ogSite }].concat(okPages.slice(0, 8).map((c) => { const nodes = D.jsonLd(c.$).filter((b) => b.parsed).flatMap((b) => D.flatten(b.parsed)); const org = nodes.find((n) => [].concat(n['@type']).some((t) => /Organization|LocalBusiness/i.test(String(t)))) || null; return { url: c.url, $: c.$, text: c.text, org, h1: c.$('h1').first().text().replace(/\s+/g, ' ').trim(), ogSite: c.$('meta[property="og:site_name"]').attr('content') || '' }; }));
  const id = D.identity(idPages);
  const addr = id.matrix.addresses[0];
  const osm = addr ? await osmLookup(addr.value) : null;
  if (osm) id.findings.push(F('id_osm', 2, 'Address on OpenStreetMap (free public map)', osm.status, 'info', osm.note, ''));
  findings.push(...id.findings);

  const strip = (x) => { const { $, text, ...rest } = x; return rest; };
  const counts = {}; findings.forEach((f) => { counts[f.verdict] = (counts[f.verdict] || 0) + 1; });
  const labels = [];
  const l1fail = findings.filter((f) => f.level === 1 && f.verdict === 'FAIL').length;
  const l2warn = id.findings.filter((f) => ['WARNING', 'FAIL'].includes(f.verdict)).length;
  if (l1fail) labels.push('Ready for technical correction');
  if (id.matchConfidence.level !== 'high' || l2warn) labels.push('Identity cleanup candidate');
  if (!l1fail && !l2warn) labels.push('Strong technical baseline (Levels 1-2); visibility not yet tested');
  return { ...base, httpStatus: page.status, finalUrl: page.url, redirectChain: page.chain, findings, counts, crawlers, identity: { matrix: id.matrix, matchConfidence: id.matchConfidence }, crawled: crawled.map(strip), coverage, decisionLabels: labels,
    notAssessed: ['Level 3 geographic findability (use the guided test sheet)', 'Level 4 recommendation visibility (use the guided test sheet)', 'Level 5 commercial performance (needs the business\'s own data or Found First page tracking)'],
    limits: ['Raw HTML only: content added by JavaScript after load is not seen.', 'robots.txt permission is not proof a crawler visits or indexes a page.', 'Simulated crawler visits use the crawler name only.', 'A passing technical baseline does not predict rankings, recommendations or sales.'],
    elapsedMs: Date.now() - started };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawUrl = req.query && req.query.url;
  if (!rawUrl || typeof rawUrl !== 'string') { res.status(400).json({ error: 'Missing required "url" query parameter.' }); return; }
  try { await assertPublicUrl(rawUrl); } catch (e) { res.status(400).json({ error: `That address cannot be checked: ${e.message}.` }); return; }
  try { res.status(200).json(await assess(rawUrl)); }
  catch (e) { res.status(500).json({ error: `Internal error: ${e.message}` }); }
};
module.exports.assess = assess;
