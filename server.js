#!/usr/bin/env node
'use strict';
/**
 * Image Extractor — local server
 * - Crawls a page (or a whole site) and finds every image it references
 * - Rewrites thumbnail / resized URLs to their full-resolution originals
 * - Proxies images so the browser can preview, convert and ZIP them
 *
 * Run:  node server.js      then open http://localhost:3000
 * Optional JS rendering:    npm install puppeteer
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
// HOSTED = running on a web host (Render, Railway, Fly…), which always sets PORT.
const HOSTED = !!(process.env.PORT || process.env.RENDER || process.env.HOSTED);
const HOST = process.env.HOST || (HOSTED ? '0.0.0.0' : '127.0.0.1');
const MAX_PAGES = HOSTED ? 200 : 2000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const PAGE_TIMEOUT = 20000;

let puppeteer = null;
try { puppeteer = require('puppeteer'); } catch (_) { /* optional */ }
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) browserPromise = puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  return browserPromise;
}

const IMG_EXT = /\.(jpe?g|jfif|png|gif|webp|avif|svg|bmp|ico|tiff?|heic)$/i;
const NON_PAGE_EXT =
  /\.(jpe?g|jfif|png|gif|webp|avif|svg|bmp|ico|tiff?|heic|pdf|zip|rar|7z|gz|tgz|tar|mp3|mp4|m4a|m4v|mov|avi|webm|wav|ogg|flac|docx?|xlsx?|pptx?|csv|json|xml|rss|txt|css|js|mjs|woff2?|ttf|otf|eot|exe|dmg|msi|apk|iso)$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------- Public-site safety (hosted mode only) ------------------- */
// On a public server, never let visitors make it fetch private/internal addresses.
const dns = require('dns').promises;
const net = require('net');
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
async function assertPublic(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('Blocked address');
}
async function safeFetch(url, init = {}) {
  if (!HOSTED) {
    const r = await fetch(url, { ...init, redirect: 'follow' });
    r.finalUrl = r.url || url;
    return r;
  }
  let cur = url;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublic(cur);
    const r = await fetch(cur, { ...init, redirect: 'manual' });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      r.body && r.body.cancel().catch(() => {});
      cur = new URL(loc, cur).href;
      continue;
    }
    r.finalUrl = cur;
    return r;
  }
  throw new Error('Too many redirects');
}

// Simple per-visitor rate limits so one person can't monopolise a free server.
const hits = new Map();
function rateLimited(req, bucket, perMinute) {
  if (!HOSTED) return false;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const key = bucket + ip, now = Date.now();
  const h = hits.get(key) || { n: 0, t: now };
  if (now - h.t > 60000) { h.n = 0; h.t = now; }
  h.n++; hits.set(key, h);
  if (hits.size > 50000) hits.clear();
  return h.n > perMinute;
}

/* ----------------------------- URL helpers ----------------------------- */

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') {
      const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch (_) { return m; }
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k] ?? m;
  });
}

function resolveUrl(raw, base) {
  if (!raw) return null;
  let s = decodeEntities(String(raw).trim());
  if (!s || /^(#|javascript:|mailto:|tel:|about:|blob:|sms:)/i.test(s)) return null;
  if (/^data:/i.test(s)) return /^data:image\//i.test(s) ? s : null;
  if (s.startsWith('//')) s = 'https:' + s;
  try {
    const u = base ? new URL(s, base) : new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.href;
  } catch (_) { return null; }
}

function parseSrcset(s) {
  const out = [];
  s = String(s || '').trim();
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    const start = i;
    while (i < s.length && !/\s/.test(s[i])) i++;
    let url = s.slice(start, i);
    let desc = '';
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    else {
      const ds = i;
      while (i < s.length && s[i] !== ',') i++;
      desc = s.slice(ds, i).trim();
      i++;
    }
    if (!url) continue;
    let score = 1;
    const w = desc.match(/([\d.]+)w/i);
    const x = desc.match(/([\d.]+)x/i);
    if (w) score = parseFloat(w[1]);
    else if (x) score = parseFloat(x[1]) * 1000;
    out.push({ url, score });
  }
  return out;
}
const bestFromSrcset = (s) => {
  const c = parseSrcset(s);
  if (!c.length) return null;
  c.sort((a, b) => b.score - a.score);
  return c[0].url;
};

function cssUrls(css) {
  const out = [];
  const re = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
  let m;
  while ((m = re.exec(css))) {
    const u = m[2].trim();
    if (!u || u.startsWith('#')) continue;
    if (/\.(woff2?|ttf|otf|eot|css)(\?|#|$)/i.test(u)) continue;
    out.push(u);
  }
  return out;
}

const CLOUDINARY_KEY = /^(?:w|h|c|q|f|dpr|ar|g|e|t|x|y|b|fl|r|a|o|bo|z|l|u|so|eo|du|ac|sp|pg|cs|dn|if|vc)_[^/]*$/;
const SIZE_PARAMS = [
  'w', 'h', 'width', 'height', 'resize', 'fit', 'crop', 'quality', 'q', 'dpr', 'maxwidth', 'maxheight',
  'mw', 'mh', 'imwidth', 'sw', 'sh', 'tr', 'itok', 'auto', 'fm',
];

/**
 * Turn a thumbnail / resized image URL into the best guess at the
 * full-resolution original. The client falls back to the original URL if
 * the upgraded one fails to load, so being a little aggressive is safe.
 */
function upgradeUrl(raw) {
  if (!raw || raw.startsWith('data:')) return raw;
  let u;
  try { u = new URL(raw); } catch (_) { return raw; }
  const host = u.hostname.toLowerCase();
  let p = u.pathname;

  // Next.js / Vercel / Netlify image optimisers: the real URL is a parameter
  if (/\/_next\/image\/?$|\/_vercel\/image\/?$|\/\.netlify\/images\/?$/.test(p) && u.searchParams.get('url')) {
    const inner = resolveUrl(u.searchParams.get('url'), u.origin);
    if (inner) return upgradeUrl(inner);
  }
  // Nuxt IPX: /_ipx/<modifiers>/<path>
  const ipx = p.match(/^\/_ipx\/[^/]+\/(.+)$/);
  if (ipx) {
    const inner = /^https?:/.test(decodeURIComponent(ipx[1])) ? decodeURIComponent(ipx[1]) : u.origin + '/' + ipx[1];
    return upgradeUrl(inner);
  }
  // Wikimedia thumbnails
  if (host.endsWith('wikimedia.org')) {
    const m = p.match(/^(.*)\/thumb\/(.+)\/[^/]+$/);
    if (m) { p = m[1] + '/' + m[2]; u.hostname = 'upload.wikimedia.org'; }
  }
  // Cloudinary transformations
  const cl = p.match(/^(.*?\/(?:image|video)\/(?:upload|private|authenticated)\/)(.*)$/);
  if (cl) {
    const segs = cl[2].split('/');
    while (segs.length > 1 && segs[0].split(',').every((t) => CLOUDINARY_KEY.test(t))) segs.shift();
    p = cl[1] + segs.join('/');
  }
  // ImageKit path transformations
  p = p.replace(/\/tr:[^/]+\//, '/');
  // WordPress-style "-300x200" size suffix
  p = p.replace(/-\d{2,5}x\d{2,5}(?=\.(?:jpe?g|png|gif|webp|avif)$)/i, '');
  // Shopify size suffixes
  if (/shopify/.test(host) || /\/cdn\/shop\//.test(p)) {
    p = p.replace(
      /_(?:\d+x\d*|x\d+|pico|icon|thumb|small|compact|medium|large|grande|master)(?:_crop_[a-z]+)?(?:@\dx)?(?=\.\w+$)/i,
      ''
    );
  }
  // Amazon
  if (/media-amazon\.com|images-amazon\.com|ssl-images-amazon\.com/.test(host)) {
    p = p.replace(/\._[^/]*_\.(jpe?g|png|gif|webp)$/i, '.$1');
  }
  // Ghost
  p = p.replace(/\/content\/images\/size\/w\d+(?:h\d+)?\//, '/content/images/');
  // Drupal image styles
  p = p.replace(/\/files\/styles\/[^/]+\/(?:public|private)\//, '/files/');
  // Pinterest
  if (host === 'i.pinimg.com') p = p.replace(/^\/\d+x\d*\//, '/originals/');
  // Medium
  if (/miro\.medium\.com|cdn-images-\d\.medium\.com/.test(host)) p = p.replace(/\/(?:v2\/)?resize:[^/]+\//, '/v2/');
  // Wix
  if (host.endsWith('wixstatic.com')) p = p.replace(/(\/media\/[^/]+)\/v1\/.*$/, '$1');
  // Google user content / Blogger
  if (/googleusercontent\.com$|ggpht\.com$|bp\.blogspot\.com$/.test(host)) {
    p = p.replace(/=(?:[swh]\d+)[a-z0-9-]*$/i, '=s0');
    p = p.replace(/\/[swh]\d+(?:-[a-z0-9-]+)?\/(?=[^/]+$)/i, '/s0/');
  }
  u.pathname = p;
  // Squarespace
  if (/squarespace-cdn\.com|sqspcdn\.com/.test(host)) u.searchParams.set('format', 'original');
  // Generic resizing query parameters (imgix, Unsplash, Sanity, Contentful, Jetpack, Akamai...)
  for (const k of SIZE_PARAMS) u.searchParams.delete(k);
  return u.href;
}

function extOf(url) {
  if (url.startsWith('data:')) {
    const m = url.match(/^data:image\/([a-z0-9.+-]+)/i);
    if (!m) return '';
    return { jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' }[m[1].toLowerCase()] || m[1].toLowerCase();
  }
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (!m) return '';
    const e = m[1].toLowerCase();
    return { jpeg: 'jpg', jfif: 'jpg', tif: 'tiff' }[e] || e;
  } catch (_) { return ''; }
}

// JPG-only mode: drop anything whose extension says it's another image format.
// URLs with no extension (CDNs) are kept and checked by real file type later.
const NON_JPG = new Set(['png', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tiff', 'heic', 'apng']);
const maybeJpg = () => true; // all formats allowed

/* ---------------------------- HTML extraction --------------------------- */

function parseAttrs(s) {
  const a = {};
  const re = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  let m;
  while ((m = re.exec(s))) a[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return a;
}

/**
 * Returns { found: [{cands:[url...], alt, kind}], links:[url], stylesheets:[url] }
 * `cands` is ordered best-first; every URL is absolute.
 */
function extract(html, base, opts = {}) {
  const found = [];
  const links = [];
  const stylesheets = [];
  const push = (rawList, kind, alt, b = base) => {
    const cands = [];
    for (const r of rawList) {
      const abs = resolveUrl(r, b);
      if (abs && !cands.includes(abs)) cands.push(abs);
    }
    if (cands.length) found.push({ cands, alt: alt ? decodeEntities(alt).trim().slice(0, 200) : '', kind });
  };

  const scripts = [];
  const styles = [];
  const svgs = [];
  let body = String(html).replace(/<!--[\s\S]*?-->/g, '');
  body = body.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_, c) => { scripts.push(c); return ''; });
  body = body.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, c) => { styles.push(c); return ''; });
  if (opts.svg !== false) {
    body = body.replace(/<svg\b[\s\S]*?<\/svg>/gi, (m) => { if (svgs.length < 150) svgs.push(m); return ''; });
  }

  const tagRe = /<([a-zA-Z][\w:-]*)(\s[^>]*)?>/g;
  let m;
  while ((m = tagRe.exec(body))) {
    const t = m[1].toLowerCase();
    const a = parseAttrs(m[2] || '');

    if (a.style && /url\(/i.test(a.style)) for (const u of cssUrls(a.style)) push([u], 'CSS background');
    for (const k of ['data-bg', 'data-background', 'data-background-image', 'data-bg-src', 'data-image', 'data-img', 'data-bgset']) {
      if (!a[k]) continue;
      const fromCss = cssUrls(a[k]);
      if (fromCss.length) fromCss.forEach((u) => push([u], 'CSS background'));
      else if (k === 'data-bgset') { const b = bestFromSrcset(a[k]); if (b) push([b], 'CSS background'); }
      else push([a[k]], 'lazy background');
    }

    switch (t) {
      case 'img': {
        const lazy = a['data-src'] || a['data-lazy-src'] || a['data-original'] || a['data-lazy'];
        push(
          [
            a['data-large-file'], a['data-orig-file'], a['data-full'], a['data-full-src'], a['data-zoom-image'],
            a['data-zoom'], a['data-hi-res-src'], a['data-hires'], a['data-src-large'], a['data-large'],
            bestFromSrcset(a['data-srcset']), bestFromSrcset(a['data-lazy-srcset']), bestFromSrcset(a.srcset),
            a['data-lazy-src'], a['data-src'], a['data-original'], a['data-lazy'], a.src,
          ].filter(Boolean),
          lazy ? 'img (lazy)' : a.srcset ? 'img (srcset)' : 'img',
          a.alt || a.title
        );
        break;
      }
      case 'source':
        if (a.srcset || a['data-srcset']) push([bestFromSrcset(a['data-srcset']), bestFromSrcset(a.srcset)].filter(Boolean), 'picture');
        break;
      case 'meta': {
        const key = (a.property || a.name || a.itemprop || '').toLowerCase();
        if (a.content && /^(og:image(:url|:secure_url)?|twitter:image(:src)?|image|thumbnail|thumbnailurl|msapplication-tileimage)$/.test(key))
          push([a.content], 'social preview');
        break;
      }
      case 'link': {
        const rel = (a.rel || '').toLowerCase();
        if (/icon|image_src|apple-touch/.test(rel) && a.href) push([a.href], 'icon');
        if (rel.includes('preload') && (a.as || '').toLowerCase() === 'image') push([bestFromSrcset(a.imagesrcset), a.href].filter(Boolean), 'preload');
        if (rel.split(/\s+/).includes('stylesheet') && a.href) { const s = resolveUrl(a.href, base); if (s) stylesheets.push(s); }
        break;
      }
      case 'a':
      case 'area': {
        const abs = resolveUrl(a.href, base);
        if (!abs) break;
        let pth = '';
        try { pth = new URL(abs).pathname; } catch (_) {}
        if (IMG_EXT.test(pth) && !/\/(File|Image|Datei|Fichier|Archivo|Bestand):/i.test(pth)) push([abs], 'linked full-size');
        else links.push(abs);
        break;
      }
      case 'video':
        if (a.poster) push([a.poster], 'video poster');
        break;
      case 'image':
        if (a.href || a['xlink:href']) push([a.href || a['xlink:href']], 'svg image');
        break;
      case 'input':
        if ((a.type || '').toLowerCase() === 'image' && a.src) push([a.src], 'img');
        break;
      case 'object':
        if (a.data && IMG_EXT.test(a.data)) push([a.data], 'object');
        break;
      default:
        break;
    }
  }

  for (const css of styles) for (const u of cssUrls(css)) push([u], 'CSS');

  if (opts.scripts !== false) {
    let n = 0;
    const re = /https?:\/\/[^\s"'<>()\\]+?\.(?:jpe?g|png|gif|webp|avif)(?:\?[^\s"'<>()\\]*)?(?=["'\s)<\\,]|$)/gi;
    for (let c of scripts) {
      c = c.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
      let mm;
      while ((mm = re.exec(c)) && n < 400) { push([mm[0]], 'script / JSON'); n++; }
    }
  }

  for (let svg of svgs) {
    if (svg.length < 150 || svg.length > 300000) continue;
    if (!/xmlns=/.test(svg.slice(0, 400))) svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    found.push({ cands: ['data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)], alt: '', kind: 'inline SVG' });
  }

  return { found, links, stylesheets };
}

/* -------------------------------- Fetching ------------------------------- */

async function fetchText(url, accept) {
  const r = await safeFetch(url, {
    signal: AbortSignal.timeout(PAGE_TIMEOUT),
    headers: { 'user-agent': UA, accept: accept || 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9' },
  });
  const type = (r.headers.get('content-type') || '').toLowerCase();
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return { text: await r.text(), finalUrl: r.finalUrl, type };
}

async function fetchPage(url, render) {
  if (!render || !puppeteer) {
    const r = await fetchText(url);
    if (r.type && !/html|xml/.test(r.type)) throw new Error(`Not an HTML page (${r.type.split(';')[0]})`);
    return { html: r.text, finalUrl: r.finalUrl, network: [] };
  }
  const browser = await getBrowser();
  const page = await browser.newPage();
  const network = new Set();
  page.on('response', (resp) => {
    try { if (resp.request().resourceType() === 'image' && resp.ok()) network.add(resp.url()); } catch (_) {}
  });
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
    // scroll down to trigger lazy-loaded images
    await page.evaluate(async () => {
      await new Promise((done) => {
        let y = 0;
        const step = () => {
          window.scrollBy(0, 700);
          y += 700;
          if (y >= document.documentElement.scrollHeight || y > 40000) return done();
          setTimeout(step, 120);
        };
        step();
      });
    });
    await sleep(1000);
    return { html: await page.content(), finalUrl: page.url(), network: [...network] };
  } finally {
    page.close().catch(() => {});
  }
}

async function sitemapPages(origin, limit) {
  const pages = [];
  const sitemaps = [];
  try {
    const robots = await fetchText(origin + '/robots.txt', 'text/plain');
    for (const m of robots.text.matchAll(/^\s*sitemap:\s*(\S+)/gim)) sitemaps.push(m[1]);
  } catch (_) {}
  sitemaps.push(origin + '/sitemap.xml', origin + '/sitemap_index.xml');
  const seen = new Set();
  let fetched = 0;
  while (sitemaps.length && fetched < 12 && pages.length < limit) {
    const sm = sitemaps.shift();
    if (seen.has(sm) || /\.gz$/i.test(sm)) continue;
    seen.add(sm);
    try {
      fetched++;
      const { text } = await fetchText(sm, 'application/xml,text/xml,*/*');
      if (!/<(urlset|sitemapindex)\b/i.test(text)) continue;
      const isIndex = /<sitemapindex\b/i.test(text);
      for (const m of text.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*(.*?)\s*(?:\]\]>)?\s*<\/loc>/gi)) {
        const loc = decodeEntities(m[1]);
        if (isIndex) sitemaps.push(loc);
        else if (pages.length < limit) pages.push(loc);
      }
    } catch (_) {}
  }
  return pages;
}

/* --------------------------------- Crawler -------------------------------- */

const normHost = (h) => h.toLowerCase().replace(/^www\./, '');

async function runExtraction(req, res, q) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  const send = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  let aborted = false;
  res.on('close', () => { aborted = true; });
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);

  const mode = q.get('mode') === 'crawl' ? 'crawl' : 'single';
  const render = q.get('render') === '1' && !!puppeteer;
  const opts = { scripts: q.get('scripts') !== '0', svg: q.get('svg') !== '0' };
  const scanCss = q.get('css') !== '0';
  const seeds = (q.get('urls') || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (/^https?:\/\//i.test(s) ? s : 'https://' + s))
    .map((s) => resolveUrl(s))
    .filter(Boolean)
    .slice(0, 50);
  if (!seeds.length) {
    send('fatal', { error: 'Enter at least one valid URL.' });
    clearInterval(ping);
    return res.end();
  }
  const maxPages = mode === 'crawl' ? Math.min(Math.max(parseInt(q.get('maxPages')) || 50, 1), MAX_PAGES) : seeds.length;
  const maxDepth = Math.min(Math.max(parseInt(q.get('depth')) || 3, 0), 20);
  const concurrency = render ? 2 : 4;

  const scope = new Set(seeds.map((s) => normHost(new URL(s).hostname)));
  const inScope = (u) => { try { return scope.has(normHost(new URL(u).hostname)); } catch (_) { return false; } };
  const pageKey = (u) => u.replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/i, '');
  const seenPages = new Set();
  const queue = [];
  const enqueue = (url, depth) => {
    const k = pageKey(url);
    if (seenPages.has(k)) return;
    seenPages.add(k);
    queue.push({ url, depth });
  };
  seeds.forEach((s) => enqueue(s, 0));

  if (mode === 'crawl' && q.get('sitemap') !== '0') {
    for (const origin of new Set(seeds.map((s) => new URL(s).origin))) {
      if (aborted) break;
      send('status', { msg: `Reading sitemap for ${origin}…` });
      const pages = await sitemapPages(origin, maxPages * 2);
      let added = 0;
      for (const p of pages) {
        const abs = resolveUrl(p);
        if (abs && inScope(abs) && !NON_PAGE_EXT.test(new URL(abs).pathname)) { enqueue(abs, 1); added++; }
      }
      send('status', { msg: added ? `Sitemap: ${added} pages found` : 'No sitemap found — following links instead' });
    }
  }

  const seenImages = new Set();
  const cssCache = new Map();
  let started = 0;
  let active = 0;
  let done = 0;
  let total = 0;
  let nextId = 1;

  async function processPage({ url, depth }) {
    send('status', { msg: `Fetching ${url}` });
    const { html, finalUrl, network } = await fetchPage(url, render);
    seenPages.add(pageKey(finalUrl));
    const { found, links, stylesheets } = extract(html, finalUrl, opts);

    if (scanCss) {
      for (const css of stylesheets.slice(0, 12)) {
        if (!cssCache.has(css)) {
          cssCache.set(
            css,
            fetchText(css, 'text/css,*/*;q=0.1')
              .then((r) => cssUrls(r.text).map((u) => resolveUrl(u, r.finalUrl)).filter(Boolean))
              .catch(() => [])
          );
        }
        for (const u of await cssCache.get(css)) found.push({ cands: [u], alt: '', kind: 'stylesheet' });
      }
    }
    for (const u of network) found.push({ cands: [u], alt: '', kind: 'network (rendered)' });

    const items = [];
    for (const f of found) {
      const cands = f.cands.filter((c) => !(c.startsWith('data:') && c.length < 300) && maybeJpg(c)); // skip placeholders + non-JPGs
      if (!cands.length) continue;
      let hd = upgradeUrl(cands[0]);
      if (!maybeJpg(hd)) hd = cands[0];
      if (seenImages.has(hd)) continue;
      seenImages.add(hd);
      cands.forEach((c) => seenImages.add(c));
      const tries = [hd, ...cands].filter((v, i, arr) => arr.indexOf(v) === i);
      items.push({
        id: nextId++,
        url: hd,
        tries,
        upgraded: hd !== cands[0],
        alt: f.alt,
        kind: f.kind,
        page: finalUrl,
        ext: extOf(hd) || extOf(cands[0]),
      });
    }
    total += items.length;
    for (let i = 0; i < items.length; i += 100) send('images', { items: items.slice(i, i + 100) });

    if (mode === 'crawl' && depth < maxDepth) {
      for (const l of links) {
        if (!inScope(l)) continue;
        let pth;
        try { pth = new URL(l).pathname; } catch (_) { continue; }
        if (NON_PAGE_EXT.test(pth) || /\/(wp-json|feed|cart|checkout|login|logout|wp-admin|account)(\/|$)/i.test(pth)) continue;
        enqueue(l, depth + 1);
      }
    }
    return items.length;
  }

  async function worker() {
    while (!aborted && started < maxPages) {
      const item = queue.shift();
      if (!item) {
        if (active === 0) return;
        await sleep(150);
        continue;
      }
      started++;
      active++;
      try {
        const n = await processPage(item);
        done++;
        send('page', { url: item.url, images: n, done, total, queued: Math.min(queue.length, maxPages - started), maxPages });
      } catch (e) {
        done++;
        send('page', { url: item.url, error: String((e && e.message) || e), done, total, queued: Math.min(queue.length, maxPages - started), maxPages });
      } finally {
        active--;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  clearInterval(ping);
  send('done', { pages: done, images: total, limitHit: mode === 'crawl' && started >= maxPages && queue.length > 0 });
  res.end();
}

/* ---------------------------------- Proxy --------------------------------- */

const TYPE_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp' };

async function proxyImage(req, res, q) {
  const target = resolveUrl(q.get('u') || '');
  if (!target || target.startsWith('data:')) { res.writeHead(400); return res.end('bad url'); }
  const headers = { 'user-agent': UA, accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' };
  const ref = q.get('ref');
  if (ref && /^https?:\/\//.test(ref)) headers.referer = ref;
  const isHead = req.method === 'HEAD';
  try {
    let r = await safeFetch(target, { method: isHead ? 'HEAD' : 'GET', headers, signal: AbortSignal.timeout(30000) });
    if (isHead && (!r.ok || !r.headers.get('content-type'))) {
      r = await safeFetch(target, { headers, signal: AbortSignal.timeout(30000) });
      r.body && r.body.cancel().catch(() => {});
    }
    if (!r.ok) { res.writeHead(502, { 'x-upstream-status': String(r.status) }); return res.end(); }
    let type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type || /octet-stream|binary/.test(type)) type = TYPE_BY_EXT[extOf(r.finalUrl)] || type || 'application/octet-stream';
    if (!type.startsWith('image/') && !/octet-stream/.test(type)) {
      r.body && r.body.cancel().catch(() => {});
      res.writeHead(415);
      return res.end();
    }
    const out = {
      'content-type': type,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      'x-final-url': encodeURI(r.finalUrl),
    };
    const len = r.headers.get('content-length');
    if (len) out['x-size'] = len;
    res.writeHead(200, out);
    if (isHead || !r.body) return res.end();
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.writeHead(504);
    res.end();
  }
}

/* --------------------------------- Server --------------------------------- */

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// The page can live in public/index.html or right next to server.js.
const INDEX = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public', 'index.html')
  : path.join(__dirname, 'index.html');

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (u.pathname === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ render: !!puppeteer, hosted: HOSTED, maxPages: MAX_PAGES }));
    }
    if (u.pathname === '/api/extract' && req.method === 'GET') {
      if (rateLimited(req, 'x', 10)) { res.writeHead(429); return res.end('Too many requests — wait a minute.'); }
      return runExtraction(req, res, u.searchParams);
    }
    if (u.pathname === '/api/img' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (rateLimited(req, 'i', 1500)) { res.writeHead(429); return res.end(); }
      return proxyImage(req, res, u.searchParams);
    }
    if (u.pathname === '/api/html' && req.method === 'POST') {
      const { html, base } = JSON.parse(await readBody(req));
      const baseUrl = base ? resolveUrl(/^https?:/i.test(base) ? base : 'https://' + base) : null;
      const { found } = extract(html || '', baseUrl);
      const seen = new Set();
      let id = 1;
      const items = [];
      for (const f of found) {
        f.cands = f.cands.filter(maybeJpg);
        if (!f.cands.length) continue;
        let hd = upgradeUrl(f.cands[0]);
        if (!maybeJpg(hd)) hd = f.cands[0];
        if (seen.has(hd) || (hd.startsWith('data:') && hd.length < 300)) continue;
        seen.add(hd);
        items.push({ id: id++, url: hd, tries: [hd, ...f.cands].filter((v, i, a) => a.indexOf(v) === i), upgraded: hd !== f.cands[0], alt: f.alt, kind: f.kind, page: baseUrl || '', ext: extOf(hd) });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ items }));
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e.message || e));
  }
});

function openBrowser(url) {
  if (process.env.NO_OPEN === '1' || HOSTED) return;
  const { exec } = require('child_process');
  const cmd = process.platform === 'darwin' ? `open "${url}"` : process.platform === 'win32' ? `start "" "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

if (require.main === module) {
  // If the port is busy (another app, or the extractor already running), try the next few.
  let port = PORT;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && port < PORT + 10) {
      port++;
      server.listen(port, HOST);
    } else {
      console.error('\n  Could not start the server:', e.message, '\n');
      process.exit(1);
    }
  });
  server.on('listening', () => {
    const url = `http://localhost:${port}`;
    console.log(`\n  Image Extractor is running →  ${url}\n`);
    console.log(puppeteer ? '  JavaScript rendering: available\n' : '  JavaScript rendering: off  (run "npm install puppeteer" to enable)\n');
    console.log('  Leave this window open while you use it. Press Ctrl+C (or close the window) to stop.\n');
    openBrowser(url);
  });
  server.listen(port, HOST);
}

module.exports = { extract, upgradeUrl, parseSrcset, server };
