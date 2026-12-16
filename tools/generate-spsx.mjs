#!/usr/bin/env node
// generate-spsx.mjs — crawl superpsx.com PS5 games into a catalog JSON (spsx.json).
// Local test tool; touches no live feed, no worker, no console.
//
// Pipeline:
//   1. category listing pages  -> post url, title, poster
//   2. each game post          -> description, release + updated dates,
//                                  dll-* download page links
//   3. each dll-* page         -> version blocks (titleId + region) and file blocks
//                                  (format, note, host links)
// Output uses the catalog `packages` schema the worker merges by titleId.
//
// Usage:
//   node generate-spsx.mjs [--limit N] [--pages N] [--delay ms] [--out spsx.json]
//
// Politeness: normal browser UA, fixed delay, backoff on 429/5xx, stop on repeated
// failure. robots.txt disallowed paths (/wp-json/, /search/) are never used.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "https://www.superpsx.com";
const CATEGORY = `${BASE}/category/ps5/ps5-games-latest/`;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const PW_TAG = "(pw: SuperPSX)";
const TITLE_ID_RE = /^[A-Z]{4}\d{5}$/;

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

async function fetchHtml(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    });
    if (res.ok) return await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(DELAY * (attempt + 2));
      continue;
    }
    throw new Error(`HTTP ${res.status} ${url}`);
  }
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
      const href = /href="(https:\/\/(?:www\.)?superpsx\.com\/[^"]+)"/.exec(art);
      const title = /entry-title[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/.exec(art);
      const poster = /data-bgset="([^"]+)"/.exec(art);
      if (!href || !title) continue;
      const postUrl = decode(href[1]);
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
  // dll pages appear as "dll-<slug>" and also as "dll<slug>" (no hyphen, e.g. dllsh2ps5)
  const dllLinks = [
    ...new Set(
      [...html.matchAll(/href="(https:\/\/(?:www\.)?superpsx\.com\/(dll[^\/"?#]+)\/?)"/g)].map(
        (m) => decode(m[1])
      )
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
    const regionMatch = /[-–]\s*([A-Z]{2,4})\b/.exec(verTitle);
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
      const hostRe =
        /<a[^>]*href="([^"]+)"[^>]*class="spsx-btn spsx-host"[^>]*>([\s\S]*?)<\/a>/g;
      let hm;
      while ((hm = hostRe.exec(chunk))) {
        const url = decode(hm[1]);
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
          for (const link of v.links) {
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

export { crawlListing, parsePost, parseDll, fetchHtml, decode, TITLE_ID_RE };