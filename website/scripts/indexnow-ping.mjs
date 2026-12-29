// Official IndexNow post-deploy notifier for domscrub.com.
// Notifies Bing, Yahoo, DuckDuckGo, Ecosia, Yandex, Seznam, Naver, and AI search partners
// whenever new, updated, or removed canonical URLs are deployed to domscrub.com.
//
// Usage:
//   npm --prefix website run indexnow:ping
//   node website/scripts/indexnow-ping.mjs --dry-run
//   node website/scripts/indexnow-ping.mjs --all
//   node website/scripts/indexnow-ping.mjs --skip-live-check
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_HOST = 'domscrub.com';
const DEFAULT_ENDPOINT = 'https://api.indexnow.org/indexnow';
const DEFAULT_PUBLIC_DIR = path.join(root, 'public');
const DEFAULT_SITEMAP_PATH = path.join(root, 'dist', 'sitemap.xml');
const DEFAULT_STATE_PATH = path.join(root, '.indexnow-state.json');
const KEY_FILENAME_RE = /^([0-9a-f]{32})\.txt$/i;
const MAX_URLS_PER_REQUEST = 10000;

export function findIndexNowKey(publicDir = DEFAULT_PUBLIC_DIR) {
  if (!fs.existsSync(publicDir)) {
    throw new Error(`Public directory not found: ${publicDir}`);
  }
  const matches = [];
  for (const entry of fs.readdirSync(publicDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const match = KEY_FILENAME_RE.exec(entry.name);
    if (!match) continue;
    const expectedKey = match[1].toLowerCase();
    const filePath = path.join(publicDir, entry.name);
    const content = fs.readFileSync(filePath, 'utf8').trim().toLowerCase();
    if (content === expectedKey) {
      matches.push({ key: expectedKey, fileName: entry.name, filePath });
    }
  }
  if (matches.length === 0) {
    throw new Error(`No valid 32-character hex IndexNow key file found in ${publicDir}.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple IndexNow key files found in ${publicDir}: ${matches.map((m) => m.fileName).join(', ')}`
    );
  }
  return matches[0];
}

function decodeXmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parseSitemapEntries(xml, host = DEFAULT_HOST) {
  const entries = new Map();
  const originPrefix = `https://${host}/`;
  const urlBlockRe = /<url\b[^>]*>([\s\S]*?)<\/url>/gi;

  for (const match of String(xml || '').matchAll(urlBlockRe)) {
    const block = match[1];
    const locMatch = /<loc>([\s\S]*?)<\/loc>/i.exec(block);
    if (!locMatch) continue;
    const loc = decodeXmlEntities(locMatch[1].trim());
    if (!loc.startsWith(originPrefix)) continue;
    const lastmodMatch = /<lastmod>([\s\S]*?)<\/lastmod>/i.exec(block);
    const lastmod = lastmodMatch ? decodeXmlEntities(lastmodMatch[1].trim()) : '';
    entries.set(loc, lastmod);
  }
  return entries;
}

export function diffSitemapUrls(currentEntries, previousUrls = null, { submitAll = false } = {}) {
  const currentMap =
    currentEntries instanceof Map
      ? currentEntries
      : new Map(Object.entries(currentEntries || {}));

  if (submitAll || !previousUrls || typeof previousUrls !== 'object') {
    const all = [...currentMap.keys()];
    return {
      added: all,
      updated: [],
      removed: [],
      urlList: all,
    };
  }

  const added = [];
  const updated = [];
  const removed = [];

  for (const [url, lastmod] of currentMap.entries()) {
    if (!Object.prototype.hasOwnProperty.call(previousUrls, url)) {
      added.push(url);
    } else if (previousUrls[url] !== lastmod) {
      updated.push(url);
    }
  }

  for (const prevUrl of Object.keys(previousUrls)) {
    if (!currentMap.has(prevUrl)) {
      removed.push(prevUrl);
    }
  }

  return {
    added,
    updated,
    removed,
    urlList: [...added, ...updated, ...removed],
  };
}

export function chunkUrls(urls, maxPerBatch = MAX_URLS_PER_REQUEST) {
  const batches = [];
  for (let i = 0; i < urls.length; i += maxPerBatch) {
    batches.push(urls.slice(i, i + maxPerBatch));
  }
  return batches;
}

export async function verifyLiveKeyFile({ host = DEFAULT_HOST, key, fetchImpl = fetch }) {
  const keyLocation = `https://${host}/${key}.txt`;
  const res = await fetchImpl(keyLocation, {
    method: 'GET',
    headers: { Accept: 'text/plain', 'User-Agent': 'DOMScrub-IndexNow/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  const body = (await res.text().catch(() => '')).trim().toLowerCase();
  if (!res.ok || body !== key.toLowerCase()) {
    throw new Error(
      `Live IndexNow key file is not ready at ${keyLocation} (HTTP ${res.status}). Wait for Cloudflare Pages deploy to finish, then re-run indexnow:ping.`
    );
  }
  return keyLocation;
}

export async function fetchLiveSitemapEntries({ host = DEFAULT_HOST, fetchImpl = fetch } = {}) {
  const sitemapUrl = `https://${host}/sitemap.xml`;
  const res = await fetchImpl(sitemapUrl, {
    method: 'GET',
    headers: { Accept: 'application/xml, text/xml', 'User-Agent': 'DOMScrub-IndexNow/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(
      `Could not fetch live sitemap at ${sitemapUrl} (HTTP ${res.status}). Refusing to submit unverified local dist URLs.`
    );
  }
  const xml = await res.text();
  const entries = parseSitemapEntries(xml, host);
  if (entries.size === 0) {
    throw new Error(`Live sitemap at ${sitemapUrl} returned 0 URLs for https://${host}/.`);
  }
  return entries;
}

export async function submitIndexNow({
  host = DEFAULT_HOST,
  publicDir = DEFAULT_PUBLIC_DIR,
  sitemapPath = DEFAULT_SITEMAP_PATH,
  statePath = DEFAULT_STATE_PATH,
  endpoint = DEFAULT_ENDPOINT,
  dryRun = false,
  submitAll = false,
  skipKeyVerify = false,
  skipLiveCheck = false,
  includeDiscoveryFiles = true,
  fetchImpl = fetch,
} = {}) {
  const { key } = findIndexNowKey(publicDir);
  const keyLocation = `https://${host}/${key}.txt`;

  if (!fs.existsSync(sitemapPath)) {
    throw new Error(`Sitemap not found: ${sitemapPath}. Run npm --prefix website run build first.`);
  }

  const xml = fs.readFileSync(sitemapPath, 'utf8');
  const currentEntries = parseSitemapEntries(xml, host);
  if (currentEntries.size === 0) {
    throw new Error(`No URLs for https://${host}/ found in ${sitemapPath}.`);
  }

  if (includeDiscoveryFiles) {
    const sampleLastmod = [...currentEntries.values()][0] || new Date().toISOString().split('T')[0];
    for (const extra of ['llms.txt', 'llms-full.txt']) {
      if (fs.existsSync(path.join(publicDir, extra))) {
        currentEntries.set(`https://${host}/${extra}`, sampleLastmod);
      }
    }
  }

  let previousUrls = null;
  if (fs.existsSync(statePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (saved && saved.urls && typeof saved.urls === 'object') {
        previousUrls = saved.urls;
      }
    } catch {
      previousUrls = null;
    }
  }

  const diff = diffSitemapUrls(currentEntries, previousUrls, { submitAll });
  const counts = {
    added: diff.added.length,
    updated: diff.updated.length,
    removed: diff.removed.length,
    total: diff.urlList.length,
    sitemapTotal: currentEntries.size,
  };

  if (diff.urlList.length === 0) {
    return { status: 'no_changes', host, key, keyLocation, counts, urlList: [], unDeployed: [] };
  }

  let unDeployed = [];
  let stillLiveRemoved = [];
  if (!skipLiveCheck) {
    const liveEntries = await fetchLiveSitemapEntries({ host, fetchImpl });
    if (includeDiscoveryFiles) {
      liveEntries.set(`https://${host}/llms.txt`, '');
      liveEntries.set(`https://${host}/llms-full.txt`, '');
    }
    unDeployed = [...diff.added, ...diff.updated].filter((u) => !liveEntries.has(u));
    stillLiveRemoved = diff.removed.filter((u) => liveEntries.has(u));
  }

  if (dryRun) {
    return {
      status: 'dry_run',
      host,
      key,
      keyLocation,
      counts,
      urlList: diff.urlList,
      unDeployed,
      stillLiveRemoved,
    };
  }

  if (unDeployed.length > 0 || stillLiveRemoved.length > 0) {
    const sample = [...unDeployed, ...stillLiveRemoved].slice(0, 5).join(', ');
    throw new Error(
      `Live sitemap drift detected: ${unDeployed.length} local URL(s) are not yet on live https://${host}/sitemap.xml (${sample}).`
    );
  }

  if (!skipKeyVerify) {
    await verifyLiveKeyFile({ host, key, fetchImpl });
  }

  const batches = chunkUrls(diff.urlList, MAX_URLS_PER_REQUEST);
  const httpStatuses = [];

  for (const batch of batches) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host,
        key,
        keyLocation,
        urlList: batch,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status !== 200 && res.status !== 202) {
      const detail = (await res.text().catch(() => '')).trim();
      throw new Error(
        `IndexNow submission failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`
      );
    }
    httpStatuses.push(res.status);
  }

  const nextState = {
    host,
    key,
    keyLocation,
    lastPingAt: new Date().toISOString(),
    lastSubmittedCounts: counts,
    urls: Object.fromEntries(currentEntries),
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');

  return {
    status: 'submitted',
    host,
    key,
    keyLocation,
    httpStatuses,
    counts,
    urlList: diff.urlList,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const submitAll = args.includes('--all');
  const skipKeyVerify = args.includes('--skip-key-verify');
  const skipLiveCheck = args.includes('--skip-live-check');

  try {
    const result = await submitIndexNow({ dryRun, submitAll, skipKeyVerify, skipLiveCheck });
    if (result.status === 'no_changes') {
      console.log(
        `IndexNow: no new, updated, or removed URLs since last ping (${result.counts.sitemapTotal} tracked URLs). Use --all to force a full submit.`
      );
    } else if (result.status === 'dry_run') {
      console.log(
        `[DRY RUN] IndexNow key: ${result.keyLocation}\n` +
          `URLs to submit: ${result.counts.total} (added: ${result.counts.added}, updated: ${result.counts.updated}, removed: ${result.counts.removed}; total: ${result.counts.sitemapTotal})`
      );
      for (const url of result.urlList) {
        console.log(`  - ${url}`);
      }
    } else {
      console.log(
        `IndexNow submitted ${result.counts.total} URL(s) to Bing/Yahoo/DuckDuckGo/Ecosia/Yandex (HTTP ${result.httpStatuses.join(', ')})`
      );
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
