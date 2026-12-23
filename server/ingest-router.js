/**
 * server/ingest-router.js — Express router for fetching and extracting readable
 * web articles (POST /api/ingest-url) with SSRF, redirect, MIME, and size guards.
 */

import express from 'express';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

const MAX_REDIRECTS = 5;
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const ALLOWED_MIME_TYPES = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote';

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;

  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(rawIp) {
  let ip = rawIp.split('%')[0].toLowerCase();
  // Convert embedded IPv4 dotted-quad suffix (e.g. ::ffff:127.0.0.1) to two hex groups.
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const allStr = [...left, ...new Array(Math.max(0, missing)).fill('0'), ...right];
  if (allStr.length !== 8) return null;
  const groups = allStr.map((g) => parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function isBlockedIpv6(ip) {
  const groups = parseIpv6Groups(ip);
  if (!groups) return true;

  // :: unspecified
  if (groups.every((g) => g === 0)) return true;
  // ::1 loopback
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6];
    const lo = groups[7];
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // ::ffff:0:0:0/96 SIIT IPv4-translated IPv6
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0
  ) {
    const hi = groups[6];
    const lo = groups[7];
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // ::/96 IPv4-compatible IPv6
  if (groups.slice(0, 6).every((g) => g === 0)) {
    const hi = groups[6];
    const lo = groups[7];
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // fc00::/7 unique local addresses
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(rawIp) {
  const ip = String(rawIp || '').split('%')[0];
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

async function validateTargetUrl(rawUrl, lookupFn) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const err = new Error('Invalid URL.');
    err.status = 400;
    throw err;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Only http: and https: URLs are supported.');
    err.status = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('URLs with embedded credentials are not allowed.');
    err.status = 400;
    throw err;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    const err = new Error('Access to local or private network addresses is blocked.');
    err.status = 403;
    throw err;
  }

  const literalFamily = net.isIP(host);
  if (literalFamily) {
    if (isBlockedIp(host)) {
      const err = new Error('Access to private or reserved IP addresses is blocked.');
      err.status = 403;
      throw err;
    }
    return { url: parsed, address: host, family: literalFamily };
  }

  let addresses;
  try {
    addresses = await lookupFn(host, { all: true });
  } catch {
    const err = new Error(`Could not resolve hostname: ${host}`);
    err.status = 400;
    throw err;
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    const err = new Error(`Could not resolve hostname: ${host}`);
    err.status = 400;
    throw err;
  }

  for (const entry of addresses) {
    if (!entry?.address || isBlockedIp(entry.address)) {
      const err = new Error('Target resolves to a blocked private or reserved IP address.');
      err.status = 403;
      throw err;
    }
  }

  const first = addresses[0];
  const family = first.family === 6 || net.isIPv6(first.address) ? 6 : 4;
  return { url: parsed, address: first.address, family };
}

function pinnedFetch(targetUrl, resolved, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const mod = targetUrl.protocol === 'https:' ? https : http;
    const req = mod.request(
      targetUrl,
      {
        method: 'GET',
        headers,
        signal,
        lookup: (_hostname, opts, cb) => {
          if (opts && opts.all) {
            cb(null, [{ address: resolved.address, family: resolved.family }]);
          } else {
            cb(null, resolved.address, resolved.family);
          }
        },
      },
      (incoming) => {
        const resHeaders = new Headers();
        for (const [key, val] of Object.entries(incoming.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) {
            for (const item of val) resHeaders.append(key, item);
          } else {
            resHeaders.set(key, String(val));
          }
        }
        const status = incoming.statusCode || 0;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers: resHeaders,
          body: Readable.toWeb(incoming),
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function readBoundedText(res, maxBytes) {
  const clHeader = res.headers.get('content-length');
  if (clHeader !== null) {
    const contentLength = Number(clHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      const err = new Error('Article exceeds the 5MB size limit.');
      err.status = 413;
      throw err;
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      const err = new Error('Article exceeds the 5MB size limit.');
      err.status = 413;
      throw err;
    }
    return Buffer.from(ab).toString('utf8');
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = new Error('Article exceeds the 5MB size limit.');
          err.status = 413;
          throw err;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock?.();
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function extractBlocksFromRoot(rootEl) {
  if (!rootEl) return [];
  const candidates = Array.from(rootEl.querySelectorAll(BLOCK_SELECTOR));
  const selected = [];
  const selectedSet = new Set();

  for (const el of candidates) {
    let parent = el.parentElement;
    let nested = false;
    while (parent && parent !== rootEl) {
      if (selectedSet.has(parent)) {
        nested = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (!nested) {
      selectedSet.add(el);
      selected.push(el);
    }
  }

  const paragraphs = [];
  for (const el of selected) {
    const text = String(el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) paragraphs.push(text);
  }

  if (paragraphs.length === 0) {
    const fallback = String(rootEl.textContent || '')
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return fallback;
  }

  return paragraphs;
}

function extractArticleFromHtml(html, finalUrl) {
  const { document } = parseHTML(html);
  for (const el of document.querySelectorAll('script, style, noscript')) {
    el.remove();
  }
  const fallbackTitle = document.querySelector('title')?.textContent?.replace(/\s+/g, ' ').trim() || '';

  let parsedArticle = null;
  try {
    parsedArticle = new Readability(document).parse();
  } catch {
    parsedArticle = null;
  }

  let paragraphs = [];
  if (parsedArticle?.content) {
    const { document: contentDoc } = parseHTML(parsedArticle.content);
    paragraphs = extractBlocksFromRoot(contentDoc.body || contentDoc.documentElement);
  }

  if (paragraphs.length === 0) {
    const { document: fallbackDoc } = parseHTML(html);
    for (const el of fallbackDoc.querySelectorAll('script, style, noscript, nav, footer, aside')) {
      el.remove();
    }
    const container =
      fallbackDoc.querySelector('article') ||
      fallbackDoc.querySelector('main') ||
      fallbackDoc.body ||
      fallbackDoc.documentElement;
    paragraphs = extractBlocksFromRoot(container);
  }

  const title =
    (parsedArticle?.title && parsedArticle.title.replace(/\s+/g, ' ').trim()) ||
    fallbackTitle ||
    finalUrl.hostname;
  const byline = parsedArticle?.byline ? parsedArticle.byline.replace(/\s+/g, ' ').trim() : null;
  const siteName =
    (parsedArticle?.siteName && parsedArticle.siteName.replace(/\s+/g, ' ').trim()) ||
    finalUrl.hostname;
  const excerpt =
    (parsedArticle?.excerpt && parsedArticle.excerpt.replace(/\s+/g, ' ').trim()) ||
    (paragraphs[0] ? paragraphs[0].slice(0, 240) : '');

  return { title, byline, siteName, paragraphs, excerpt };
}

export function createIngestRouter({ fetchFn, lookupFn } = {}) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    const rawUrl = req.body?.url;
    if (!rawUrl || typeof rawUrl !== 'string') {
      return res.status(400).json({ error: 'Field "url" (string) is required.' });
    }

    const doLookup = lookupFn || dns.lookup;

    try {
      let target = await validateTargetUrl(rawUrl.trim(), doLookup);
      let currentUrl = target.url;
      let response = null;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const reqInit = {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: {
            'User-Agent': 'AudioReader/1.0 (+https://localhost)',
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          },
        };
        response = fetchFn
          ? await fetchFn(currentUrl.toString(), reqInit)
          : await pinnedFetch(currentUrl, target, reqInit);

        if (REDIRECT_STATUSES.has(response.status)) {
          await response.body?.cancel?.().catch(() => {});
          const location = response.headers.get('location');
          if (!location) {
            return res.status(502).json({ error: 'Upstream redirect missing Location header.' });
          }
          if (hop === MAX_REDIRECTS) {
            return res.status(502).json({ error: 'Too many redirects.' });
          }
          let nextRaw;
          try {
            nextRaw = new URL(location, currentUrl).toString();
          } catch {
            return res.status(502).json({ error: 'Invalid redirect Location URL.' });
          }
          target = await validateTargetUrl(nextRaw, doLookup);
          currentUrl = target.url;
          continue;
        }
        break;
      }

      if (!response || !response.ok) {
        await response?.body?.cancel?.().catch(() => {});
        return res.status(502).json({
          error: `Upstream returned HTTP ${response ? response.status : 'error'}`,
        });
      }

      const rawCt = response.headers.get('content-type') || '';
      const mime = rawCt.split(';')[0].trim().toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mime)) {
        await response.body?.cancel?.().catch(() => {});
        return res.status(415).json({
          error: `Unsupported content type: ${mime || 'unknown'}`,
        });
      }

      const bodyText = await readBoundedText(response, MAX_BYTES);

      if (mime === 'text/plain') {
        const paragraphs = bodyText
          .split(/\r?\n\s*\r?\n/)
          .map((p) => p.replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        if (paragraphs.length === 0) {
          return res.status(422).json({ error: 'Could not extract readable article text from URL.' });
        }
        const firstLine = paragraphs[0].length <= 120 ? paragraphs[0] : currentUrl.hostname;
        return res.json({
          title: firstLine,
          byline: null,
          siteName: currentUrl.hostname,
          url: currentUrl.toString(),
          paragraphs,
          excerpt: paragraphs[0].slice(0, 240),
        });
      }

      const extracted = extractArticleFromHtml(bodyText, currentUrl);
      if (extracted.paragraphs.length === 0) {
        return res.status(422).json({ error: 'Could not extract readable article text from URL.' });
      }

      return res.json({
        title: extracted.title,
        byline: extracted.byline,
        siteName: extracted.siteName,
        url: currentUrl.toString(),
        paragraphs: extracted.paragraphs,
        excerpt: extracted.excerpt,
      });
    } catch (err) {
      if (err && typeof err.status === 'number') {
        return res.status(err.status).json({ error: err.message });
      }
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return res.status(504).json({ error: 'Timed out fetching article URL.' });
      }
      console.error('[server] POST /api/ingest-url error:', err);
      return res.status(502).json({ error: err?.message || 'Failed to fetch URL.' });
    }
  });

  return router;
}
