// Deeper, evidence-based checks (Levels 1 and 2 of the CORXIT five-level specification).
// Pure functions: they take already-fetched content and return findings. Nothing here guesses.
// Verdicts: PASS, FAIL, WARNING (possible issue), SKIPPED (not applicable), UNKNOWN (not enough evidence),
// BLOCKED (access prevented the test), ERROR (the test could not run), NOT ASSESSED.
const cheerio = require('cheerio');

const CRAWLERS = [
  { agent: 'Googlebot', purpose: 'Google search' },
  { agent: 'Bingbot', purpose: 'Bing search (also feeds some AI assistants)' },
  { agent: 'Google-Extended', purpose: 'Google AI training control' },
  { agent: 'GPTBot', purpose: 'OpenAI model training' },
  { agent: 'OAI-SearchBot', purpose: 'ChatGPT search' },
  { agent: 'ChatGPT-User', purpose: 'ChatGPT user-triggered retrieval' },
  { agent: 'ClaudeBot', purpose: 'Anthropic model training' },
  { agent: 'Claude-User', purpose: 'Claude user-triggered retrieval' },
  { agent: 'PerplexityBot', purpose: 'Perplexity search' },
  { agent: 'Perplexity-User', purpose: 'Perplexity user-triggered retrieval' },
  { agent: 'Applebot', purpose: 'Apple search / Siri' },
];
const KNOWN_TYPES = new Set(['Organization', 'LocalBusiness', 'Corporation', 'WebSite', 'WebPage', 'AboutPage', 'ContactPage', 'FAQPage', 'Question', 'Answer', 'Person', 'Product', 'Service', 'Offer', 'AggregateOffer', 'AggregateRating', 'Review', 'Rating', 'PostalAddress', 'GeoCoordinates', 'GeoCircle', 'Place', 'OpeningHoursSpecification', 'ImageObject', 'VideoObject', 'BreadcrumbList', 'ListItem', 'Article', 'BlogPosting', 'NewsArticle', 'HowTo', 'HowToStep', 'ContactPoint', 'Brand', 'ItemList', 'Event', 'CollectionPage', 'SearchAction', 'AutoRepair', 'AutomotiveBusiness', 'HomeAndConstructionBusiness', 'ProfessionalService', 'Store', 'Restaurant', 'FoodEstablishment', 'HealthAndBeautyBusiness', 'LegalService', 'Dentist', 'MedicalBusiness', 'RealEstateAgent', 'Plumber', 'Electrician', 'HVACBusiness', 'RoofingContractor', 'GeneralContractor', 'MovingCompany', 'LodgingBusiness', 'FinancialService', 'EntertainmentBusiness', 'SportsActivityLocation', 'ChildCare', 'TravelAgency', 'AccountingService', 'EmploymentAgency', 'Locksmith', 'HousePainter', 'Notary', 'SelfStorage', 'TouristInformationCenter', 'DaySpa', 'BeautySalon', 'HairSalon', 'NailSalon', 'AnimalShelter', 'Library', 'ShoppingCenter', 'AutoDealer', 'AutoBodyShop', 'GasStation']);
const LB_RECOMMENDED = ['openingHoursSpecification', 'openingHours', 'geo', 'priceRange', 'image', 'logo', 'areaServed', 'sameAs'];

const F = (id, level, name, verdict, severity, evidence, fix) => ({ id, level, name, verdict, severity, evidence, remediation: fix || '' });
const digits = (s) => String(s || '').replace(/\D/g, '');
const norm = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/\b(llc|l\.l\.c|inc|incorporated|corp|corporation|co|company|ltd|limited)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const types = (o) => (Array.isArray(o['@type']) ? o['@type'] : [o['@type']]).filter(Boolean).map(String);

function flatten(parsed) {
  const out = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n['@graph']) walk(n['@graph']);
    if (n['@type']) out.push(n);
    for (const k of ['mainEntity', 'acceptedAnswer', 'address', 'geo', 'author', 'publisher', 'provider', 'itemListElement', 'hasPart']) { if (n[k] && typeof n[k] === 'object') walk(n[k]); }
  })(parsed);
  return out;
}

function visibleText($) {
  const c = $.root().clone();
  c.find('script,style,noscript,template,svg').remove();
  return c.text().replace(/\s+/g, ' ').trim();
}

function jsonLd($) {
  const blocks = [];
  $('script[type="application/ld+json"]').each((i, el) => {
    const raw = $(el).contents().text(); let parsed = null; let error = null;
    try { parsed = JSON.parse(raw); } catch (e) { error = e.message; }
    blocks.push({ raw, parsed, error });
  });
  return blocks;
}

// Real robots.txt pattern matching: "*" matches any run of characters, a trailing "$" anchors the end,
// the longest matching rule wins, and Allow beats Disallow when they are the same length.
function robotsRegex(pat) {
  const anchored = /\$$/.test(pat); const body = anchored ? pat.slice(0, -1) : pat;
  return new RegExp('^' + body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''));
}
function robotsFor(groups, agent, path) {
  const a = agent.toLowerCase();
  let g = groups.filter((x) => x.agents.includes(a));
  let via = agent;
  if (!g.length) { g = groups.filter((x) => x.agents.includes('*')); via = '*'; }
  if (!g.length) return { declared: 'no rule', via: '' };
  let best = null;
  for (const grp of g) for (const r of grp.rules) {
    if (r.path === '') continue;
    let hit = false; try { hit = robotsRegex(r.path).test(path); } catch { hit = false; }
    if (hit && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.type === 'allow'))) best = r;
  }
  if (!best) return { declared: 'allowed', via };
  return { declared: best.type === 'disallow' ? 'blocked' : 'allowed', via, rule: `${best.type === 'disallow' ? 'Disallow' : 'Allow'}: ${best.path}` };
}

function parseRobots(text) {
  const groups = []; const sitemaps = []; let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.split('#')[0].trim(); if (!line) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const f = line.slice(0, i).trim().toLowerCase(); const v = line.slice(i + 1).trim();
    if (f === 'user-agent') { if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); }
    else if ((f === 'disallow' || f === 'allow') && cur) cur.rules.push({ type: f, path: v });
    else if (f === 'sitemap') sitemaps.push(v);
  }
  return { groups, sitemaps };
}

// ---- Level 1: one page --------------------------------------------------
function analyzePage({ requestedUrl, finalUrl, status, chain, headers, html }) {
  const $ = cheerio.load(html || '');
  const text = visibleText($);
  const findings = []; const L = 1;
  const fu = (() => { try { return new URL(finalUrl); } catch { return null; } })();

  findings.push(F('status', L, 'HTTP status of the page', status === 200 ? 'PASS' : (status >= 400 ? 'FAIL' : 'WARNING'), status >= 400 ? 'high' : 'low', `Final response HTTP ${status}.`, status >= 400 ? 'Make the page return 200 for visitors and crawlers.' : ''));
  const hops = (chain || []).length - 1;
  findings.push(F('redirects', L, 'Redirect chain', hops <= 1 ? 'PASS' : hops <= 3 ? 'WARNING' : 'FAIL', hops > 3 ? 'medium' : 'low', hops === 0 ? 'No redirect: the address answered directly.' : `${hops} redirect hop(s): ${(chain || []).map((c) => `${c.status} ${c.url}`).join(' → ')}.`, hops > 1 ? 'Point the old address straight at the final one in a single redirect.' : ''));
  const https = fu && fu.protocol === 'https:';
  findings.push(F('https', L, 'Served over HTTPS', https ? 'PASS' : 'FAIL', 'high', `Final address: ${finalUrl}`, https ? '' : 'Serve the site over HTTPS and redirect http:// to https://.'));
  const ct = (headers && headers['content-type']) || '';
  findings.push(F('content_type', L, 'Content type', /html/i.test(ct) ? 'PASS' : 'WARNING', 'low', `Content-Type: ${ct || '(not sent)'}`, /html/i.test(ct) ? '' : 'Send Content-Type: text/html for web pages.'));
  const xr = (headers && headers['x-robots-tag']) || '';
  findings.push(F('x_robots', L, 'X-Robots-Tag header', /noindex|none/i.test(xr) ? 'FAIL' : 'PASS', 'high', xr ? `X-Robots-Tag: ${xr}` : 'No X-Robots-Tag header sent.', /noindex|none/i.test(xr) ? 'Remove noindex from the response header if the page should be found.' : ''));
  const mr = ($('meta[name="robots"]').attr('content') || '');
  findings.push(F('meta_robots', L, 'Meta robots tag', /noindex|none/i.test(mr) ? 'FAIL' : 'PASS', 'high', mr ? `<meta name="robots" content="${mr}">` : 'No meta robots tag (default: indexable).', /noindex|none/i.test(mr) ? 'Remove noindex if the page should be found.' : ''));

  const title = ($('title').first().text() || '').replace(/\s+/g, ' ').trim();
  findings.push(F('title', L, 'Page title', !title ? 'FAIL' : (title.length < 10 || title.length > 70) ? 'WARNING' : 'PASS', !title ? 'high' : 'low', title ? `"${title}" (${title.length} characters)` : 'No <title> found.', !title ? 'Add a clear, specific title.' : (title.length > 70 ? 'Shorten the title so search results do not cut it off.' : title.length < 10 ? 'Make the title more descriptive.' : '')));
  const lang = ($('html').attr('lang') || '').trim();
  findings.push(F('lang', L, 'Page language declared', lang ? 'PASS' : 'WARNING', 'low', lang ? `lang="${lang}"` : 'No lang attribute on <html>.', lang ? '' : 'Add lang="en" (or the right language) to <html>.'));
  const vp = $('meta[name="viewport"]').attr('content') || '';
  findings.push(F('viewport', L, 'Mobile viewport', /width\s*=\s*device-width/i.test(vp) ? 'PASS' : 'FAIL', 'medium', vp ? `viewport: ${vp}` : 'No viewport meta tag.', /width\s*=\s*device-width/i.test(vp) ? '' : 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.'));

  const imgs = $('img').toArray(); const noAlt = imgs.filter((i) => !($(i).attr('alt') || '').trim() && $(i).attr('role') !== 'presentation' && $(i).attr('aria-hidden') !== 'true');
  findings.push(imgs.length ? F('img_alt', L, 'Image alt text', noAlt.length === 0 ? 'PASS' : (noAlt.length / imgs.length > .3 ? 'FAIL' : 'WARNING'), 'low', `${imgs.length - noAlt.length} of ${imgs.length} images have alt text.`, noAlt.length ? 'Describe each meaningful image in its alt text.' : '') : F('img_alt', L, 'Image alt text', 'SKIPPED', 'info', 'No <img> tags in the raw HTML.'));

  const canon = $('link[rel="canonical"]').attr('href');
  if (!canon) findings.push(F('canonical_match', L, 'Canonical address agrees with the page', 'WARNING', 'medium', 'No canonical tag.', 'Add a canonical link pointing at the preferred address.'));
  else {
    let c; try { c = new URL(canon, finalUrl); } catch { c = null; }
    if (!c) findings.push(F('canonical_match', L, 'Canonical address agrees with the page', 'FAIL', 'medium', `Canonical "${canon}" is not a valid address.`, 'Use a full, valid canonical address.'));
    else {
      const same = fu && c.origin === fu.origin && c.pathname.replace(/\/$/, '') === fu.pathname.replace(/\/$/, '');
      findings.push(F('canonical_match', L, 'Canonical address agrees with the page', same ? 'PASS' : 'WARNING', same ? 'low' : 'medium', same ? `Canonical ${c.toString()} matches the page.` : `Canonical ${c.toString()} differs from the page address ${finalUrl}. Search engines may index the other address instead.`, same ? '' : 'If this page should be found itself, make the canonical point at it.'));
    }
  }

  const words = text ? text.split(/\s+/).length : 0; const scripts = $('script[src]').length;
  findings.push(F('raw_text', L, 'Readable text in the raw HTML', words >= 80 ? 'PASS' : (scripts > 5 || $('#root,#app,#__next').length) ? 'WARNING' : 'WARNING', words >= 80 ? 'low' : 'medium', `${words} words visible in the raw HTML; ${scripts} external scripts.`, words >= 80 ? '' : 'Very little text exists before JavaScript runs. Crawlers that do not run JavaScript may see an almost empty page. The rendered page was not tested.'));

  // structured data semantics
  const blocks = jsonLd($);
  const bad = blocks.filter((b) => b.error);
  findings.push(F('schema_syntax', L, 'Structured data parses', blocks.length === 0 ? 'SKIPPED' : bad.length ? 'FAIL' : 'PASS', bad.length ? 'high' : 'info', blocks.length === 0 ? 'No JSON-LD on the page.' : bad.length ? `${bad.length} of ${blocks.length} JSON-LD block(s) are not valid JSON: ${bad.map((b) => b.error).join('; ')}` : `${blocks.length} JSON-LD block(s) parsed.`, bad.length ? 'Fix the JSON so search engines can read it.' : ''));
  const nodes = blocks.filter((b) => b.parsed).flatMap((b) => flatten(b.parsed));
  const ctxBad = blocks.filter((b) => b.parsed).some((b) => { const c = JSON.stringify((Array.isArray(b.parsed) ? b.parsed[0] : b.parsed)['@context'] || ''); return !/schema\.org/i.test(c); });
  const unknown = [...new Set(nodes.flatMap(types).filter((t) => !KNOWN_TYPES.has(t.replace(/^.*[\/#]/, ''))))];
  if (nodes.length) findings.push(F('schema_vocab', L, 'Structured data vocabulary', ctxBad ? 'WARNING' : unknown.length ? 'WARNING' : 'PASS', 'low', `${nodes.length} typed item(s). ${ctxBad ? '@context does not point at schema.org. ' : ''}${unknown.length ? `Types not in the common schema.org list this tool recognises (may still be valid): ${unknown.join(', ')}.` : 'All types are common schema.org types.'}`, ctxBad ? 'Set "@context": "https://schema.org".' : ''));

  const org = nodes.filter((n) => types(n).some((t) => /Organization|LocalBusiness|Corporation|Store|Service|Business|Repair|Dealer|Shop|Restaurant|Dentist|Plumber|Electrician|Contractor/i.test(t)));
  const lowText = text.toLowerCase(); const lowDigits = digits(text);
  const idFindings = [];
  if (org.length) {
    const o = org[0];
    const nm = String(o.name || '').trim();
    findings.push(F('schema_name_visible', L, 'Business name in schema appears on the page', !nm ? 'WARNING' : lowText.includes(nm.toLowerCase()) || norm(text).includes(norm(nm)) ? 'PASS' : 'WARNING', 'medium', nm ? `Schema name "${nm}" ${(lowText.includes(nm.toLowerCase()) || norm(text).includes(norm(nm))) ? 'is' : 'is not'} found in the visible text.` : 'Schema has no name.', 'Make the name in the markup match the name shown to visitors.'));
    const ph = digits(o.telephone).slice(-10);
    if (ph.length >= 7) findings.push(F('schema_phone_visible', L, 'Phone in schema appears on the page', lowDigits.includes(ph) || digits($('a[href^="tel:"]').toArray().map((a) => $(a).attr('href')).join(' ')).includes(ph) ? 'PASS' : 'WARNING', 'medium', `Schema telephone ${o.telephone}: ${lowDigits.includes(ph) ? 'found in the visible text' : 'not found in the visible text or tel: links'}.`, 'Show the same phone number on the page that the markup states.'));
    const ad = o.address && typeof o.address === 'object' ? o.address : null;
    if (ad && ad.streetAddress) findings.push(F('schema_address_visible', L, 'Street address in schema appears on the page', norm(text).includes(norm(ad.streetAddress)) ? 'PASS' : 'WARNING', 'low', `Schema street "${ad.streetAddress}" ${norm(text).includes(norm(ad.streetAddress)) ? 'is' : 'is not'} found in the visible text. (A service-area business may hide its address on purpose; that is not an error.)`, ''));
    if (o.url) { let ok = false; try { ok = new URL(o.url).hostname.replace(/^www\./, '') === fu.hostname.replace(/^www\./, ''); } catch {} findings.push(F('schema_url', L, 'Schema URL matches this site', ok ? 'PASS' : 'WARNING', 'medium', `Schema url: ${o.url}`, ok ? '' : 'Point the schema url at this site\'s own address.')); }
    const names = [...new Set(org.map((x) => norm(x.name)).filter(Boolean))];
    if (names.length > 1) findings.push(F('schema_conflict', L, 'Conflicting business entities', 'WARNING', 'medium', `The markup describes more than one business name: ${org.map((x) => x.name).filter(Boolean).join(' / ')}.`, 'Use one consistent name unless these are genuinely different businesses.'));
    if (types(o).some((t) => t !== 'Organization' && t !== 'Corporation')) {
      const miss = LB_RECOMMENDED.filter((k) => !(k in o) && !(k === 'openingHoursSpecification' && o.openingHours) && !(k === 'openingHours' && o.openingHoursSpecification));
      const real = miss.filter((k) => !(k === 'openingHours' || (k === 'openingHoursSpecification' && o.openingHours)));
      findings.push(F('lb_recommended', L, 'Local business details commonly used by search engines', real.length ? 'WARNING' : 'PASS', 'low', real.length ? `Not present in the markup: ${real.join(', ')}. Missing optional fields are not necessarily a defect.` : 'Hours, location, image and areas are described.', real.length ? 'Add the fields that are true for this business.' : ''));
    }
  }
  const faq = nodes.filter((n) => types(n).includes('FAQPage'));
  if (faq.length) {
    const qs = faq.flatMap((f) => [].concat(f.mainEntity || []));
    let missing = 0; const t = norm(text);
    for (const q of qs) { const a = norm(String((q.acceptedAnswer && q.acceptedAnswer.text) || '').replace(/<[^>]+>/g, ' ')); const qq = norm(q.name || ''); if (!t.includes(qq) || (a && !t.includes(a.slice(0, 60)))) missing++; }
    findings.push(F('faq_visible', L, 'FAQ markup matches visible text', qs.length === 0 ? 'WARNING' : missing === 0 ? 'PASS' : 'FAIL', 'high', `${qs.length} question(s) in the markup; ${missing} not found as visible text on the page.`, missing ? 'Search engines expect FAQ markup to match text visitors can see. Show every marked-up question and answer on the page.' : ''));
  }
  return { findings, facts: { title, words, canonical: canon || '', robotsMeta: mr, org: org[0] || null, h1: $('h1').first().text().replace(/\s+/g, ' ').trim(), ogSite: $('meta[property="og:site_name"]').attr('content') || '', text, $, nodes } };
}

// ---- Level 2: identity -------------------------------------------------
function identity(pages) {
  // pages: [{url, $, text, org, title, h1, ogSite}]
  const field = { names: [], phones: [], emails: [], addresses: [], profiles: [] };
  const add = (list, value, source, url) => { if (value) list.push({ value: String(value).trim(), source, url }); };
  for (const p of pages) {
    const $ = p.$;
    if (p.org) {
      add(field.names, p.org.name, 'schema', p.url); add(field.phones, p.org.telephone, 'schema', p.url); add(field.emails, p.org.email, 'schema', p.url);
      const a = p.org.address; if (a && typeof a === 'object') add(field.addresses, [a.streetAddress, a.addressLocality, a.addressRegion, a.postalCode].filter(Boolean).join(', '), 'schema', p.url); else if (typeof a === 'string') add(field.addresses, a, 'schema', p.url);
      [].concat(p.org.sameAs || []).forEach((s) => add(field.profiles, s, 'schema sameAs', p.url));
    }
    add(field.names, p.ogSite, 'og:site_name', p.url);
    add(field.names, p.h1, 'first heading', p.url);
    $('a[href^="tel:"]').each((i, el) => add(field.phones, ($(el).attr('href') || '').replace(/^tel:/i, ''), 'tel: link', p.url));
    $('a[href^="mailto:"]').each((i, el) => add(field.emails, ($(el).attr('href') || '').replace(/^mailto:/i, '').split('?')[0], 'mailto: link', p.url));
    const m = (p.text || '').match(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g) || [];
    [...new Set(m)].slice(0, 6).forEach((x) => add(field.phones, x, 'visible text', p.url));
    $('a[href]').each((i, el) => { const h = $(el).attr('href') || ''; if (/(facebook|instagram|linkedin|youtube|x\.com|twitter|tiktok|yelp|google\.[a-z.]+\/maps|maps\.app\.goo|g\.page|nextdoor|bbb\.org)/i.test(h) && /^https?:/i.test(h)) add(field.profiles, h, 'link on page', p.url); });
  }
  const uniq = (list, key) => { const s = new Map(); list.forEach((x) => { const k = key(x.value); if (k && !s.has(k)) s.set(k, { ...x, seenIn: [] }); if (k) s.get(k).seenIn.push(x.source); }); return [...s.values()]; };
  const phones = uniq(field.phones, (v) => digits(v).slice(-10).length >= 7 ? digits(v).slice(-10) : '');
  const emails = uniq(field.emails, (v) => v.toLowerCase());
  const names = uniq(field.names, norm);
  const addresses = uniq(field.addresses, norm);
  const profiles = uniq(field.profiles, (v) => v.toLowerCase().replace(/\/$/, '').replace(/^https?:\/\/(www\.)?/, ''));
  const findings = []; const L = 2;
  findings.push(F('id_phones', L, 'Phone numbers found on the site', phones.length <= 1 ? 'PASS' : 'WARNING', 'low', phones.length ? phones.map((p) => `${p.value} (${[...new Set(p.seenIn)].join(', ')})`).join('; ') : 'No phone number found in markup, tel: links or visible text.', phones.length > 1 ? 'More than one number may be legitimate (tracking or branch numbers). Check each is intended.' : phones.length === 0 ? 'Show a phone number visitors and machines can read.' : ''));
  const nameKeys = [...new Set(names.filter((n) => ['schema', 'og:site_name'].includes(n.source)).map((n) => norm(n.value)))];
  findings.push(F('id_names', L, 'Business name consistency', nameKeys.length <= 1 ? 'PASS' : 'WARNING', 'medium', names.length ? names.map((n) => `"${n.value}" (${[...new Set(n.seenIn)].join(', ')})`).join('; ') : 'No business name found in markup.', nameKeys.length > 1 ? 'Use one consistent business name in the markup and site name.' : ''));
  findings.push(F('id_address', L, 'Address in public markup', addresses.length ? (addresses.length === 1 ? 'PASS' : 'WARNING') : 'UNKNOWN', 'low', addresses.length ? addresses.map((a) => `${a.value} (${a.seenIn[0]})`).join('; ') : 'No address in structured data. A service-area business may hide its address on purpose; that is not an error.', addresses.length > 1 ? 'Several different addresses appear. Check they are separate branches, not stale entries.' : ''));
  findings.push(F('id_email', L, 'Email addresses found', emails.length ? 'PASS' : 'UNKNOWN', 'info', emails.length ? emails.map((e) => e.value).join('; ') : 'No mailto: link or schema email found.', ''));
  findings.push(F('id_profiles', L, 'Public profiles linked from the site', profiles.length ? 'PASS' : 'WARNING', 'low', profiles.length ? profiles.map((p) => p.value).slice(0, 12).join('; ') : 'No links to social, review or map profiles found.', profiles.length ? '' : 'Link the business\'s real profiles (and list them in schema sameAs) so machines can connect them.'));
  const agree = phones.length >= 1 && nameKeys.length === 1 && addresses.length >= 1;
  const conf = agree && phones.some((p) => p.seenIn.includes('schema') && (p.seenIn.includes('tel: link') || p.seenIn.includes('visible text'))) ? 'high' : (nameKeys.length === 1 && (phones.length || addresses.length)) ? 'medium' : 'low';
  return { findings, matrix: { names, phones, emails, addresses, profiles }, matchConfidence: { level: conf, reason: conf === 'high' ? 'Name, phone and address agree between the markup and the visible page.' : conf === 'medium' ? 'Name agrees and at least one of phone or address was found, but not all fields could be cross-checked.' : 'Not enough matching fields to confirm identity automatically. Review by hand.' } };
}

module.exports = { analyzePage, identity, parseRobots, robotsFor, jsonLd, flatten, CRAWLERS, visibleText, norm, digits };
