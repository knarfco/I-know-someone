// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const { isPrivateIp, assertPublicUrl } = require('../api/_safe');
const D = require('../api/_deep_checks');
const audit = require('../api/audit');

const GOOD = `<!doctype html><html lang="en"><head><title>Acme Window Tinting | Fort Lauderdale</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="canonical" href="https://acme.test/">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":["Organization","LocalBusiness"],"name":"Acme Window Tinting","url":"https://acme.test/","telephone":"+19545551212","address":{"@type":"PostalAddress","streetAddress":"100 Main Street","addressLocality":"Fort Lauderdale","addressRegion":"FL","postalCode":"33301"},"sameAs":["https://facebook.com/acme"]},{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Do you tint trucks?","acceptedAnswer":{"@type":"Answer","text":"Yes we tint trucks of every size at our shop."}}]}]}</script></head>
<body><h1>Acme Window Tinting</h1><p>${'Window tinting for cars trucks and homes. '.repeat(20)}</p><p>Call (954) 555-1212 or visit 100 Main Street.</p><a href="tel:+19545551212">Call</a>
<h2>Do you tint trucks?</h2><p>Yes we tint trucks of every size at our shop.</p><img src="a.jpg" alt="tint"></body></html>`;
const BAD = `<!doctype html><html><head><meta name="robots" content="noindex"><script type="application/ld+json">{bad json</script></head><body><div id="root"></div><img src="a.jpg"><img src="b.jpg"></body></html>`;
const BAD_FAQ = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Hidden question?","acceptedAnswer":{"@type":"Answer","text":"Hidden answer text here."}}]}</script></head><body><h1>Hi</h1></body></html>`;
const run = (html, extra = {}) => D.analyzePage({ requestedUrl: 'https://acme.test/', finalUrl: 'https://acme.test/', status: 200, chain: [{ url: 'https://acme.test/', status: 200 }], headers: { 'content-type': 'text/html' }, html, ...extra });
const v = (r, id) => r.findings.find((f) => f.id === id);

test('private and reserved addresses are refused', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.5', '172.16.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '100.64.0.1']) assert.ok(isPrivateIp(ip), ip);
  assert.ok(!isPrivateIp('8.8.8.8')); assert.ok(!isPrivateIp('93.184.216.34'));
  for (const u of ['http://localhost/', 'http://127.0.0.1/', 'http://169.254.169.254/latest', 'ftp://example.com/', 'http://user:pw@example.com/', 'https://example.com:8443/', 'http://foo.internal/', 'http://[::1]/']) await assert.rejects(() => assertPublicUrl(u), u);
});
test('a healthy page passes the core checks', () => {
  const r = run(GOOD);
  for (const id of ['status', 'https', 'redirects', 'title', 'lang', 'viewport', 'img_alt', 'canonical_match', 'raw_text', 'schema_syntax', 'schema_name_visible', 'schema_phone_visible', 'schema_address_visible', 'schema_url', 'faq_visible', 'meta_robots', 'x_robots']) assert.strictEqual(v(r, id).verdict, 'PASS', id + ': ' + v(r, id).evidence);
});
test('a broken page fails honestly', () => {
  const r = run(BAD);
  assert.strictEqual(v(r, 'meta_robots').verdict, 'FAIL'); assert.strictEqual(v(r, 'schema_syntax').verdict, 'FAIL');
  assert.strictEqual(v(r, 'viewport').verdict, 'FAIL'); assert.strictEqual(v(r, 'lang').verdict, 'WARNING'); assert.strictEqual(v(r, 'raw_text').verdict, 'WARNING'); assert.strictEqual(v(r, 'img_alt').verdict, 'FAIL');
  assert.strictEqual(v(r, 'title').verdict, 'FAIL');
});
test('FAQ markup that is not visible on the page fails', () => { assert.strictEqual(v(run(BAD_FAQ), 'faq_visible').verdict, 'FAIL'); });
test('x-robots-tag noindex and redirect chains are caught', () => {
  assert.strictEqual(v(run(GOOD, { headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex' } }), 'x_robots').verdict, 'FAIL');
  const ch = [1, 2, 3, 4, 5].map((n) => ({ url: 'https://a.test/' + n, status: n < 5 ? 301 : 200 }));
  assert.strictEqual(v(run(GOOD, { chain: ch }), 'redirects').verdict, 'FAIL');
  assert.strictEqual(v(run(GOOD, { finalUrl: 'http://acme.test/' }), 'https').verdict, 'FAIL');
});
test('schema phone not shown on page is flagged; missing source is not a defect', () => {
  const r = run(GOOD.replace(/\(954\) 555-1212/g, 'our number').replace('tel:+19545551212', 'tel:+1999'));
  assert.strictEqual(v(r, 'schema_phone_visible').verdict, 'WARNING');
});
test('robots.txt parsing and per-crawler rules', () => {
  const p = D.parseRobots('User-agent: *\nDisallow: /private\n\nUser-agent: GPTBot\nDisallow: /\n\nSitemap: https://acme.test/sitemap.xml');
  assert.strictEqual(D.robotsFor(p.groups, 'GPTBot', '/').declared, 'blocked');
  assert.strictEqual(D.robotsFor(p.groups, 'ClaudeBot', '/').declared, 'allowed');
  assert.strictEqual(D.robotsFor(p.groups, 'ClaudeBot', '/private/x').declared, 'blocked');
  assert.strictEqual(D.robotsFor(D.parseRobots('').groups, 'GPTBot', '/').declared, 'no rule');
  assert.deepStrictEqual(p.sitemaps, ['https://acme.test/sitemap.xml']);
});
test('identity: agreeing fields give high confidence; conflicts route to review', () => {
  const r = run(GOOD); const f = r.facts;
  const ok = D.identity([{ url: 'https://acme.test/', $: f.$, text: f.text, org: f.org, h1: f.h1, ogSite: '' }]);
  assert.strictEqual(ok.matchConfidence.level, 'high');
  assert.strictEqual(ok.matrix.phones.length, 1);
  const two = D.identity([{ url: 'a', $: f.$, text: f.text + ' also call 305-555-9999', org: f.org, h1: f.h1, ogSite: '' }]);
  assert.strictEqual(two.findings.find((x) => x.id === 'id_phones').verdict, 'WARNING');
  const lowI = D.identity([{ url: 'a', $: require('cheerio').load('<p>hi</p>'), text: 'hi', org: null, h1: '', ogSite: '' }]);
  assert.strictEqual(lowI.matchConfidence.level, 'low');
});
test('the original nine checks are unchanged', () => {
  assert.strictEqual(audit.CRITERIA_META.length, 9);
  const $ = require('cheerio').load(GOOD);
  assert.strictEqual(audit.checks.checkH1($).verdict, 'PASS');
});
test('robots wildcard rules only block what they actually match', () => {
  const p = D.parseRobots('User-agent: *\nDisallow: /*/wcb/wcb\nDisallow: /*.pdf$\nAllow: /private/ok\nDisallow: /private');
  const f = (path) => D.robotsFor(p.groups, 'GPTBot', path).declared;
  assert.strictEqual(f('/'), 'allowed');
  assert.strictEqual(f('/about/'), 'allowed');
  assert.strictEqual(f('/x/wcb/wcb'), 'blocked');
  assert.strictEqual(f('/menu.pdf'), 'blocked');
  assert.strictEqual(f('/menu.pdf?x=1'), 'allowed');
  assert.strictEqual(f('/private/ok'), 'allowed');
  assert.strictEqual(f('/private/other'), 'blocked');
});
