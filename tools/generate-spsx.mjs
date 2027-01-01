#!/usr/bin/env node
// generate-spsx.mjs - crawl superpsx.com PS5 games into a catalog JSON (spsx.json).
// Local test tool; touches no live feed, no worker, no console.
//
// Pipeline:
//   1. category listing pages  -> post url, title, poster
//   2. each game post          -> description, release + updated dates,
//                                  dll-* download page links
//   3. each dll-* page         -> version blocks (titleId + region) and file blocks
//                                  (format, note, host links)
//   4. MoCha links             -> resolve superpsx.com/go/mocha/<slug> redirect to
//                                  mocha.my/share/<token> and attach the share's real
//                                  file name and size from api.mocha.my
// Output uses the catalog `packages` schema the worker merges by titleId.
//
// Usage:
//   node generate-spsx.mjs [--limit N] [--pages N] [--delay ms] [--out spsx.json]
//
// Politeness: normal browser UA, fixed delay, backoff on 429/5xx, stop on repeated
// failure. robots.txt disallowed paths (/wp-json/, /search/) are never used.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "https://www.superpsx.com";
const CATEGORY = `${BASE}/category/ps5/ps5-games-latest/`;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const PW_TAG = "(pw: SuperPSX)";
const TITLE_ID_RE = /^[A-Z]{4}\d{5}$/;
const MOCHA_GO_RE = /^https?:\/\/(?:www\.)?superpsx\.com\/go\/mocha\/[A-Za-z0-9_-]+\/?(?:[?#].*)?$/i;
const MOCHA_SHARE_RE = /^https?:\/\/mocha\.my\/share\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i;

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const LIMIT = parseInt(getArg("limit", "0"), 10); // 0 = all posts
const PAGES = parseInt(getArg("pages", "60"), 10); // listing page cap
const DELAY = parseInt(getArg("delay", "1300"), 10);
const OUT = getArg("out", "spsx.json");

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cloudflare answers 403 to node's undici TLS fingerprint from datacenter IPs
// (e.g. GitHub Actions runners) while curl with the same UA passes. httpFetch
// tries native fetch first; the first 403 or transport error switches the whole
// run to curl. SPSX_FORCE_CURL=1 exercises the curl path locally.
let curlBlocked = process.env.SPSX_FORCE_CURL === "1";
// Some GitHub runner IP ranges are refused by superpsx.com's Cloudflare even through curl (403 on
// every request, verified 2026-12-25). Google's read-only translate mirror (translate.goog) answers
// 200 from those runners for the listing, post and dll pages, so the first superpsx 403 switches the
// whole run to the mirror and every link found in the mirrored HTML is mapped back to superpsx.com
// before parsing. SPSX_FORCE_RELAY=1 tests the mirror path locally.
let relayMode = process.env.SPSX_FORCE_RELAY === "1";

function curlResponse(status, headersObj, body) {
  const lower = {};
  for (const [k, v] of Object.entries(headersObj)) lower[k.toLowerCase()] = v ?? "";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => lower[String(n).toLowerCase()] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function curlFetch(url, init = {}) {
  const headers = init.headers ?? {};
  const args = ["-sS", "--max-time", "60", "-A", headers["User-Agent"] ?? UA];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "user-agent") continue;
    args.push("-H", `${k}: ${v}`);
  }
  if (init.redirect === "manual") {
    const out = execFileSync("curl", [...args, "-i", url], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const head = out.split(/\r?\n\r?\n/)[0] ?? "";
    const sm = /^HTTP\/[\d.]+ (\d+)/.exec(head);
    const lm = /^location:\s*([^\r\n]+)/im.exec(head);
    return curlResponse(sm ? Number(sm[1]) : 0, { location: lm ? lm[1].trim() : "" }, "");
  }
  const out = execFileSync("curl", [...args, "-L", "-w", "\n__HTTP__%{http_code}", url], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  const i = out.lastIndexOf("\n__HTTP__");
  const status = i >= 0 ? Number(out.slice(i + "\n__HTTP__".length)) : 0;
  return curlResponse(status, {}, i >= 0 ? out.slice(0, i) : out);
}

async function httpFetch(url, init) {
  // In relay mode every superpsx page goes through the mirror with curl (the mirror follows its
  // own redirects; curl -L does that here).
  if (relayMode && superpsxHost(url)) return curlFetch(relayUrl(url), init);
  if (!curlBlocked) {
    try {
      const res = await fetch(url, init);
      if (res.status !== 403) return res;
      curlBlocked = true;
    } catch {
      curlBlocked = true;
    }
  }
  return curlFetch(url, init);
}

async function fetchHtml(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await httpFetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    });
    if (res.ok) return await res.text();
    // The runner's IP range is refused directly: read the page through the translate mirror.
    if (res.status === 403 && superpsxHost(url) && !relayMode) {
      relayMode = true;
      log("superpsx direct 403: switching to the translate mirror");
      continue;
    }
    // 403/429/5xx are retried: Cloudflare's datacenter-IP block is often per-request, and the
    // mirror may pace bursts. Mirror retries wait longer.
    if ((res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 6) {
      const wait = relayMode && superpsxHost(url)
        ? DELAY * (attempt + 2) + 2000 * (attempt + 1)
        : DELAY * (attempt + 2);
      await sleep(wait);
      continue;
    }
    throw new Error(`HTTP ${res.status} ${url}`);
  }
}

// --- MoCha link enrichment ----------------------------------------------------------------
// A dll page links to superpsx.com/go/mocha/<slug>, which answers 302 to mocha.my/share/<token>.
// The share API names the real file (originalName) and its exact size (fileSize): the app uses
// both for the format, the capture check and the catalog's size. Resolution is cached by source
// URL; any failure leaves the original link in place, because the app also understands the raw
// superpsx.com/go/mocha address and captures the file in the console browser.
const mochaCache = new Map();

async function resolveMochaShare(shareUrl, token) {
  const apiUrl = `https://api.mocha.my/api/shares/${encodeURIComponent(token)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await httpFetch(apiUrl, {
        headers: { "User-Agent": UA, Accept: "application/json" },
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      log(`mocha metadata failed (${token}): ${e.message}`);
      break;
    }
    if (res.ok) {
      try {
        const data = await res.json();
        const share = data?.share;
        const fileName =
          typeof share?.originalName === "string" ? share.originalName.trim() : "";
        const sizeBytes = Number(share?.fileSize);
        return {
          url: shareUrl,
          ...(fileName ? { fileName } : {}),
          ...(Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? { sizeBytes } : {}),
        };
      } catch (e) {
        log(`mocha metadata unreadable (${token}): ${e.message}`);
        break;
      }
    }
    if ((res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(1000 * (attempt + 2));
      continue;
    }
    if (res.status !== 404 && res.status !== 410) log(`mocha metadata HTTP ${res.status} (${token})`);
    break;
  }
  return { url: shareUrl };
}

async function resolveMochaRedirect(url) {
  if (relayMode && superpsxHost(url)) {
    // Through the mirror the /go/mocha/ page lands on mocha-my.translate.goog/share/<token>; the
    // share page's <base> names the real mocha.my/share/<token> address.
    try {
      const res = await httpFetch(url, {
        headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
      });
      if (res.ok) {
        const body = await res.text();
        const share = /mocha(?:-my\.translate\.goog|\.my)\/share\/([A-Za-z0-9_-]+)/i.exec(body);
        if (share) return { shareUrl: `https://mocha.my/share/${share[1]}`, token: share[1] };
      }
    } catch {
      // keep the original link; the app's browser capture resolves it on the console
    }
    return null;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await httpFetch(url, {
        redirect: "manual",
        headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      log(`mocha redirect failed (${url}): ${e.message}`);
      return null;
    }
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      let target;
      try {
        target = new URL(location, url).href;
      } catch {
        target = location;
      }
      const share = MOCHA_SHARE_RE.exec(target);
      if (share) return { shareUrl: `https://mocha.my/share/${share[1]}`, token: share[1] };
      log(`mocha redirect went elsewhere (${url}): ${target.slice(0, 120)}`);
      return null;
    }
    if ((res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(1000 * (attempt + 2));
      continue;
    }
    log(`mocha redirect HTTP ${res.status} (${url})`);
    return null;
  }
  return null;
}

async function enrichLink(link) {
  const url = link?.url;
  if (!url || !MOCHA_GO_RE.test(url) && !MOCHA_SHARE_RE.test(url)) return link;
  let pending = mochaCache.get(url);
  if (!pending) {
    pending = (async () => {
      const direct = MOCHA_SHARE_RE.exec(url);
      const target = direct
        ? { shareUrl: `https://mocha.my/share/${direct[1]}`, token: direct[1] }
        : await resolveMochaRedirect(url);
      if (!target) return { url };
      if (!direct) await sleep(120);
      return await resolveMochaShare(target.shareUrl, target.token);
    })();
    mochaCache.set(url, pending);
  }
  return { ...link, ...(await pending) };
}

const decode = (s) =>
  String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#8211;/g, "\u2013")
    .replace(/&#8212;/g, "\u2014")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
const strip = (s) =>
  decode(String(s || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

// --- translate mirror helpers ------------------------------------------------------------
// superpsx.com pages read through Google's translate mirror (`www-superpsx-com.translate.goog`)
// rewrite internal links to the mirror host and external links to translate.google.com/website.
// normalizeUrl() turns either form back into the real address before the parsers see it, and
// relayUrl() maps a real superpsx.com address to its mirror address for fetching.
const RELAY_Q = "_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en";
function superpsxHost(url) {
  try {
    return /^(?:www\.)?superpsx\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
function relayUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!/^(?:www\.)?superpsx\.com$/i.test(parsed.hostname)) return url;
  const host = parsed.hostname.toLowerCase().startsWith("www.")
    ? "www-superpsx-com.translate.goog"
    : "superpsx-com.translate.goog";
  const query = parsed.search ? `${parsed.search.slice(1)}&${RELAY_Q}` : RELAY_Q;
  return `https://${host}${parsed.pathname}?${query}${parsed.hash}`;
}
function normalizeUrl(raw) {
  let url = String(raw || "").replace(/&amp;/g, "&").trim();
  if (!url) return "";
  try {
    if (/^https?:\/\/translate\.google\.com\/website\?/i.test(url)) {
      const wrapped = new URL(url).searchParams.get("u");
      if (wrapped) url = wrapped;
    }
  } catch {
    // leave as it is
  }
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === "www-superpsx-com.translate.goog" || host === "superpsx-com.translate.goog") {
      parsed.hostname = host.startsWith("www-") ? "www.superpsx.com" : "superpsx.com";
      for (const key of [...parsed.searchParams.keys()]) {
        if (key.startsWith("_x_tr")) parsed.searchParams.delete(key);
      }
      url = parsed.href;
    }
  } catch {
    // leave as it is
  }
  return url.replace(/\?$/, "");
}
const POST_PATH_RE = /^https?:\/\/(?:www\.)?superpsx\.com\//i;
const NON_POST_PATH_RE = /\/(?:category|tag|author|feed|wp-|page)\b/i;
const DLL_PATH_RE = /^https?:\/\/(?:www\.)?superpsx\.com\/dll[^/?#]+\/?(?:[?#].*)?$/i;

// --- step 1: category listing -------------------------------------------------------------
async function crawlListing() {
  const posts = [];
  const seen = new Set();
  for (let p = 1; p <= PAGES && (!LIMIT || posts.length < LIMIT); p++) {
    const url = p === 1 ? CATEGORY : `${CATEGORY}page/${p}/`;
    let html;
    try {
      html = await fetchHtml(url);
    } catch (e) {
      if (/HTTP 404/.test(e.message)) break; // pagination exhausted
      throw e;
    }
    const re = /<article[^>]*class="item[^>]*hentry[^>]*>([\s\S]*?)<\/article>/g;
    let m;
    while ((m = re.exec(html)) && (!LIMIT || posts.length < LIMIT)) {
      const art = m[0];
      const hrefs = [...art.matchAll(/href="([^"]+)"/g)]
        .map((hm) => normalizeUrl(hm[1]))
        .filter((u) => POST_PATH_RE.test(u));
      const postUrl =
        hrefs.find((u) => {
          try {
            return !NON_POST_PATH_RE.test(new URL(u).pathname);
          } catch {
            return false;
          }
        }) ||
        hrefs[0] ||
        "";
      const title = /entry-title[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/.exec(art);
      const poster = /data-bgset="([^"]+)"/.exec(art);
      if (!postUrl || !title) continue;
      if (seen.has(postUrl)) continue;
      seen.add(postUrl);
      posts.push({
        url: postUrl,
        title: strip(title[1]),
        poster: poster ? decode(poster[1]) : "",
      });
    }
    log(`listing page ${p}: ${posts.length} posts`);
    await sleep(DELAY);
  }
  return posts.slice(0, LIMIT || undefined);
}
// --- step 2: game post --------------------------------------------------------------------
function parsePost(html) {
  const desc = strip(
    /<meta property="og:description" content="([^"]*)"/.exec(html)?.[1] || ""
  ).slice(0, 400);
  const modified =
    /<meta property="article:modified_time" content="([^"]*)"/.exec(html)?.[1] || "";
  const published =
    /<meta property="article:published_time" content="([^"]*)"/.exec(html)?.[1] || "";
  // dll pages appear as "dll-<slug>" and also as "dll<slug>" (no hyphen, e.g. dllsh2ps5).
  // Links may be wrapped by the translate mirror; normalizeUrl() restores the real address.
  const dllLinks = [
    ...new Set(
      [...html.matchAll(/href="([^"]+)"/g)]
        .map((m) => normalizeUrl(m[1]))
        .filter((u) => DLL_PATH_RE.test(u))
    ),
  ];
  return { desc, modified, published, dllLinks };
}

// --- step 3: dll download page -------------------------------------------------------------
const FMT_LABEL = { fpkg: "FPKG", exfat: "EXFAT", dump: "DUMP", pkg: "PKG" };

function parseDll(html) {
  const versions = [];
  // each <section class="spsx-ver"> block runs until the next section or end of body
  const chunks = html
    .split(/<section[^>]*class="spsx-ver"[^>]*>/)
    .slice(1)
    .map((c) => c.split(/<section[^>]*class="spsx-ver"/)[0]);
  for (const body of chunks) {
    const verTitle = strip(
      /class="spsx-ver-t"[^>]*>([\s\S]*?)<\/[a-z0-9]+>/.exec(body)?.[1] || ""
    );
    const idMatch = /([A-Z]{4}\d{5})/.exec(verTitle);
    const regionMatch = /[--]\s*([A-Z]{2,4})\b/.exec(verTitle);
    const titleId = idMatch ? idMatch[1] : "";
    const region = regionMatch ? regionMatch[1] : "";
    const links = [];
    // Two markup variants exist on dll pages:
    //   A) <div class="spsx-file" data-fmt="fpkg"> ...
    //   B) <div class="spsx-file"> (no data-fmt; format only inside a span or absent)
    // (?![\w-]) keeps the wrapper (spsx-files) and info/name/note/hosts divs out.
    const fileRe =
      /<div([^>]*\bclass="spsx-file(?![\w-])"[^>]*)>([\s\S]*?)(?=<div[^>]*\bclass="spsx-file(?![\w-])"|<\/section|$)/g;
    let fm;
    while ((fm = fileRe.exec(body))) {
      const attrs = fm[1] || "";
      const fmt = ((/data-fmt="([^"]*)"/.exec(attrs)?.[1] || "").trim()).toLowerCase();
      const fmtLabel = FMT_LABEL[fmt] || (fmt ? fmt.toUpperCase() : "");
      const chunk = fm[2];
      const note = strip(
        /class="spsx-file-note"[^>]*>([\s\S]*?)<\/[a-z0-9]+>/.exec(chunk)?.[1] || ""
      );
      // file-name reads like "Game <span ...>FPKG</span>" or "DLCs <span ...>FPKG</span>";
      // the word before the format span is the block kind (Game / DLCs / Update ...)
      const nameRaw = /class="spsx-file-name"[^>]*>([\s\S]*?)<\/div>/.exec(chunk)?.[1] || "";
      const kind = strip(nameRaw.replace(/<span[\s\S]*?<\/span>/g, " "));
      // Attribute order differs between the site's HTML and the mirror's: read the anchor's
      // attributes as a whole and keep the ones whose class carries spsx-host.
      const hostRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let hm;
      while ((hm = hostRe.exec(chunk))) {
        const attrsA = hm[1] || "";
        if (!/class="[^"]*\bspsx-host\b[^"]*"/i.test(attrsA)) continue;
        const hrefA = /href="([^"]+)"/i.exec(attrsA);
        if (!hrefA) continue;
        const url = normalizeUrl(hrefA[1]);
        const hostLabel = strip(hm[2]);
        if (!url) continue;
        const name = [
          kind && kind !== "Game" ? kind : "",
          fmtLabel,
          note,
          hostLabel && hostLabel !== fmtLabel ? `[${hostLabel}]` : "",
          PW_TAG,
        ]
          .filter(Boolean)
          .join(" ")
          .trim();
        links.push({ name, url });
      }
    }
    if (links.length) versions.push({ titleId, region, verTitle, links });
  }
  return versions;
}

// --- main ---------------------------------------------------------------------------------
async function main() {
  const posts = await crawlListing();
  log(`crawling ${posts.length} game posts`);
  const packages = new Map();
  let n = 0;
  for (const post of posts) {
    n++;
    try {
      const postHtml = await fetchHtml(post.url);
      const { desc, modified, published, dllLinks } = parsePost(postHtml);
      let added = 0;
      for (const dllUrl of dllLinks) {
        const dllHtml = await fetchHtml(dllUrl);
        await sleep(DELAY);
        for (const v of parseDll(dllHtml)) {
          if (!TITLE_ID_RE.test(v.titleId)) continue;
          const links = await Promise.all(v.links.map(enrichLink));
          let pkg = packages.get(v.titleId);
          if (!pkg) {
            pkg = {
              titleId: v.titleId,
              title: post.title,
              category: "game",
              posterUrl: post.poster,
              description: desc,
              releaseDate: (published || "").slice(0, 10),
              updatedAt: (modified || "").slice(0, 10),
              // effective date: the site's "Updated" date when the post was
              // ever updated, otherwise its release date
              createdAt: (modified || published || "").slice(0, 10),
              downloadLinks: [],
            };
            packages.set(v.titleId, pkg);
          }
          for (const link of links) {
            if (!pkg.downloadLinks.some((l) => l.url === link.url)) {
              pkg.downloadLinks.push(link);
              added++;
            }
          }
        }
      }
      log(`[${n}/${posts.length}] ${post.title} -> +${added} links (${packages.size} packages)`);
    } catch (e) {
      log(`skip ${post.url}: ${e.message}`);
    }
    await sleep(DELAY);
  }
  // packages.values() is in site listing order (first-appearance).
  // siteRank = position in that order; the app uses it only as a tie-breaker
  // for same-date entries, so equal dates keep superpsx.com's listing order.
  const packagesArr = [...packages.values()];
  packagesArr.forEach((p, i) => { p.siteRank = i; });
  const out = {
    schemaVersion: 1,
    revision: 1,
    generatedAt: new Date().toISOString(),
    source: { id: "superpsx", name: "SuperPSX", url: BASE },
    packages: packagesArr,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  log(`wrote ${OUT}: ${out.packages.length} packages, ${out.packages.reduce((s, p) => s + p.downloadLinks.length, 0)} links`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { enrichLink, normalizeUrl, relayUrl, parsePost, parseDll };
