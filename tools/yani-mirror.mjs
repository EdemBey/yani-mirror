// Static mirror of the api.yani.tv data plugin/yummyani.js needs. Resumable: every run lists the catalogue
// (100 titles a request), fetches the full records that are new/changed/airing/old as far as the time budget goes,
// then rewrites the sharded JSON (records a/, recommendations r/, videos v/, id indexes i/, search s/, section lists l/, feed, random pool) under --out. The state lives in --out/state.json (the data branch carries it between runs).
//   node tools/yani-mirror.mjs --out DIR [--max-minutes 300] [--pages N] [--recs-top N] [--rps 1]
// HTTPS_PROXY (with NODE_USE_ENV_PROXY=1, Node 24) routes it through WARP. Sharding comes from plugin/yummyani.js itself.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative } from 'node:path';

const src = readFileSync(fileURLToPath(new URL('../plugin/yummyani.js', import.meta.url)), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < i) throw new Error('plugin block not found: ' + a); return src.slice(i, j); };
export const P = new Function(cut('// MIRROR-PURE-BEGIN', '// MIRROR-PURE-END') +
  'return { fnv, pad, normTitle, recordFile, recsFile, videosFile, indexFile, searchFile, listFile, mirrorPlan, seasonQuery, MIRROR_ID_SHARDS, MIRROR_LIST_CHUNK };')();
export const SECTIONS = new Function('return ' + /var SECTIONS = (\[[\s\S]*?\n {2}\]);/.exec(src)[1])();

const DAY = 86400;
const round = (n, d) => Math.round((+n || 0) * 10 ** d) / 10 ** d;
const poster = (p) => (p && (p.big || p.medium || p.fullsize)) || '';

// ---- compaction: API-shaped, only what the plugins read ----

const ids = (r) => ({ kp_id: +r?.kp_id || 0, myanimelist_id: +r?.myanimelist_id || 0, shikimori_id: +r?.shikimori_id || 0 });

// A catalogue/recommendation/viewing-order item: no other_titles, no episodes.
export function slimItem(a) {
  const o = { anime_id: a.anime_id, anime_url: a.anime_url, title: a.title, poster: { big: poster(a.poster) },
    rating: typeof a.rating === 'number' ? round(a.rating, 2) : round(a.rating?.average, 2) };
  if (a.type) o.type = { alias: a.type.alias, name: a.type.name };
  if (a.year != null) o.year = a.year;
  if (a.anime_status) o.anime_status = { alias: a.anime_status.alias };
  if (a.remote_ids) o.remote_ids = ids(a.remote_ids);
  if (a.data) o.data = { text: a.data.text };
  return o;
}

// The full record (`/anime/<url>?need_videos=false`), stamped with the fetch time: everything the plugins read; the heavy rest
// (creators, random_screenshots, the *_count counters, poster sizes) is dropped.
export function slimRecord(a, now) {
  const o = slimItem(a);
  o.description = a.description || '';
  o.other_titles = a.other_titles || [];
  o.episodes = { count: a.episodes?.count || 0, aired: a.episodes?.aired || 0, next_date: a.episodes?.next_date || 0, prev_date: a.episodes?.prev_date || 0 };
  o.genres = (a.genres || []).map((g) => ({ id: g.id, title: g.title, alias: g.alias }));
  o.studios = (a.studios || []).map((x) => ({ id: x.id, title: x.title }));
  if (a.season != null) o.season = a.season;
  if (a.min_age) o.min_age = { value: a.min_age.value, title: a.min_age.title };
  if (a.duration != null) o.duration = a.duration;
  if (a.original != null) o.original = a.original;
  if (a.views != null) o.views = a.views;
  o.viewing_order = (a.viewing_order || []).map(slimItem);
  o._t = Math.floor(now);
  return o;
}

// `/anime/<id>/videos`: the uploads that carry YummyAnime's skip timings. online_mod's kodikTimings reads only Kodik uploads:
// number, player, dubbing, skips (opening/ending {time, length}); index and duration ride along. The rest (iframe, author, views) is dropped.
export const slimVideos = (list) => (list || []).filter((v) => /kodik/i.test(v.data?.player)).map((v) => ({ number: String(v.number), index: v.index,
  duration: v.duration, data: { player: v.data.player, dubbing: v.data.dubbing }, skips: v.skips || { opening: null, ending: null } }));

// What a listing row says that can change the full record; views/rating/top move daily and don't count.
export const listHash = (a) => createHash('sha1').update(JSON.stringify([a.title, a.year, a.type?.alias, a.anime_status?.alias,
  a.season, a.remote_ids && ids(a.remote_ids), poster(a.poster)])).digest('hex').slice(0, 10);

// ---- what to fetch this run ----

const status = (r) => r.anime_status?.alias;

// listed: Map id -> {item, h, views}; have: Map id -> {rec, h} (previous run); returns ids ordered by priority:
// new first, then changed (a listing field moved, or the moderation log shows an accepted edit: `forced`), then airing records older than 20 h and announced ones older than a week (going on air shows in the listing), then released ones older than staleDays. Popular first inside a group.
export function planFull(listed, have, now, staleDays = 90, forced = new Set()) {
  const maxAge = { released: staleDays * DAY, announcement: 7 * DAY };
  const groups = [[], [], [], []];
  for (const [id, l] of listed) {
    const h = have.get(id);
    if (!h || !h.rec) groups[0].push(id);
    else if (h.h !== l.h || forced.has(id)) groups[1].push(id);
    else if (now - h.rec._t > (maxAge[status(l.item)] ?? 20 * 3600)) groups[status(l.item) === 'released' ? 3 : 2].push(id);
  }
  const views = (id) => listed.get(id).views;
  return groups.flatMap((g) => g.sort((a, b) => views(b) - views(a) || a - b));
}

// Recommendations and videos (`store`: id -> {_t}): ids (most viewed first, only the first `top`) that have none yet, are older
// than 90 days (30 when the title is not released yet), or are in `refresh`.
export function planExtra(listed, store, now, top, refresh = new Set()) {
  return [...listed.keys()].sort((a, b) => listed.get(b).views - listed.get(a).views || a - b).slice(0, top)
    .filter((id) => !store.has(id) || now - store.get(id)._t > (status(listed.get(id).item) === 'released' ? 90 : 30) * DAY || refresh.has(id));
}
export const planRecs = planExtra;

// ---- layout: packs and indexes ----

const bucket = (rows, fileOf, keyOf, valueOf) => {
  const files = new Map();
  for (const r of rows) {
    const f = fileOf(r);
    if (!files.has(f)) files.set(f, {});
    files.get(f)[keyOf(r)] = valueOf(r);
  }
  return files;
};

export const recordPacks = (records) => bucket(records, (r) => P.recordFile(r.anime_url), (r) => r.anime_url, (r) => r);
export const recsPacks = (recs) => bucket([...recs], ([id]) => P.recsFile(id), ([id]) => id, ([, v]) => v);
export const videosPacks = (vids) => bucket([...vids], ([id]) => P.videosFile(id), ([id]) => id, ([, v]) => v);

// kp / shikimori / MAL id -> anime_url (the lowest anime_id wins: the first part of a franchise sharing one id).
export function indexFiles(records) {
  const files = new Map();
  for (const r of [...records].sort((a, b) => b.anime_id - a.anime_id)) {
    const fi = P.indexFile('id', r.anime_id); // a reload of a title's page keeps only its anime_id
    if (!files.has(fi)) files.set(fi, {});
    files.get(fi)[r.anime_id] = r.anime_url;
    for (const [kind, field] of [['kp', 'kp_id'], ['sh', 'shikimori_id'], ['mal', 'myanimelist_id']]) {
      const id = r.remote_ids?.[field];
      if (!(id > 0)) continue;
      const f = P.indexFile(kind, id);
      if (!files.has(f)) files.set(f, {});
      files.get(f)[id] = r.anime_url;
    }
  }
  return files;
}

// Title search: one row per (title, 3-letter prefix), [url, year, type, title, normalised], popular first.
export function searchFiles(records, viewsOf) {
  const files = new Map();
  for (const r of [...records].sort((a, b) => viewsOf(b) - viewsOf(a) || a.anime_id - b.anime_id)) {
    const seen = new Set();
    for (const t of [r.title, ...r.other_titles.slice(0, 6)]) {
      const n = P.normTitle(t), f = P.searchFile(n);
      if (!f || seen.has(f)) continue;
      seen.add(f);
      if (!files.has(f)) files.set(f, []);
      files.get(f).push([r.anime_url, r.year || 0, r.type?.alias || '', r.title, n]);
    }
  }
  return files;
}

// ---- disk ----

const readJson = (f, dflt) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : dflt);
const writeJson = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(v)); };
const jsonFiles = (d) => (existsSync(d) ? readdirSync(d, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => join(d, f)) : []);

function load(out) {
  const have = new Map(); // id -> {rec, h}
  const state = readJson(join(out, 'state.json'), { v: 1, h: {}, views: {} });
  for (const f of jsonFiles(join(out, 'a'))) for (const rec of Object.values(readJson(f))) have.set(rec.anime_id, { rec, h: state.h[rec.anime_id] });
  const recs = new Map();
  for (const f of jsonFiles(join(out, 'r'))) for (const [id, v] of Object.entries(readJson(f))) recs.set(+id, v);
  const vids = new Map();
  for (const f of jsonFiles(join(out, 'v'))) for (const [id, v] of Object.entries(readJson(f))) vids.set(+id, v);
  return { have, recs, vids, state };
}

// ---- the API ----

class Fatal extends Error {}

// api(path) -> parsed JSON; at most `rps` requests a second, backs off on 429/5xx/network errors, stops (Fatal) on a ban.
export function makeApi({ base = 'https://old.yummyani.me/api', rps = 1, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxErrors = 5, log = () => {} } = {}) {
  let last = 0, errors = 0;
  return async function api(path) {
    for (let attempt = 0; ; attempt++) {
      const wait = last + 1000 / rps - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      let status = 0;
      try {
        const res = await fetchImpl(base + path, { headers: { Lang: 'ru', Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' } });
        status = res.status;
        if (status === 200) { errors = 0; return await res.json(); }
        // 400: the API refuses this one path (a slug with an en dash), not us; skipped like a missing title
        if (status === 404 || status === 400) { errors = 0; return null; }
        if (status === 403 || status === 451) throw new Fatal(`${status} on ${path}: the WAF has banned this IP`);
      } catch (e) {
        if (e instanceof Fatal) throw e;
        log(`network error on ${path}: ${e.message}`);
      }
      if (++errors >= maxErrors || attempt >= 3) throw new Fatal(`${errors} errors in a row, last ${status || 'network'} on ${path}`);
      const pause = Math.min(30000 * 2 ** attempt, 240000);
      log(`${status || 'network error'} on ${path}: waiting ${pause / 1000} s`);
      await sleep(pause);
    }
  };
}

// ---- the run ----

// shard {k, n}: only the titles with anime_id % n === k get their record, recommendations and videos fetched (n runs side by side,
// each into its own --out, joined by merge()); the listing and the section lists are fetched by every shard.
export async function run({ api, out, now = Date.now() / 1000, deadline = Infinity, pages = Infinity, recsTop = Infinity, urls = [], log = () => {}, clock = Date.now, shard = null }) {
  const { have, recs, vids, state } = load(out);
  const stat = { listed: 0, full: 0, recs: 0, videos: 0, left: 0, complete: false, stopped: '' };
  const listed = new Map();
  const dirtyRec = new Set(), dirtyRecs = new Set(), dirtyVids = new Set();
  let list = {}; // section files built this run

  try {
    // 1. the whole catalogue, 100 a request, oldest id first so that new titles append at the end
    // (urls: a slice for tests and demos instead: these titles and their viewing orders, each record fetched once)
    const prefetched = new Map();
    if (urls.length) {
      const todo = urls.slice(), seen = new Set(urls);
      while (todo.length) {
        const a = (await api(`/anime/${todo.shift()}?need_videos=false`))?.response;
        if (!a) continue;
        prefetched.set(a.anime_id, a);
        listed.set(a.anime_id, { item: slimItem(a), h: listHash(a), views: a.views || 0 });
        for (const v of a.viewing_order || []) if (!seen.has(v.anime_url)) { seen.add(v.anime_url); todo.push(v.anime_url); }
      }
    } else {
      // a row without anime_url has no page: the plugins can't open it, and `/anime/` + '' answers with the catalogue
      const add = (rows) => { for (const a of rows) if (a.anime_url) listed.set(a.anime_id, { item: slimItem(a), h: listHash(a), views: a.views || 0 }); };
      const list = async (page, forward) => (await api(`/anime?limit=100&offset=${page * 100}&sort=id&sort_forward=${forward}`))?.response || [];
      let ended = false;
      for (let page = 0; page < pages && !ended; page++) {
        const rows = await list(page, true);
        add(rows);
        ended = rows.length < 100;
      }
      // the API serves no row past 20000: the newest ones come from the other end, down to a title already listed.
      // shortcut: reaches 40000 titles, past that the listing stays incomplete (nothing is removed) and needs a split by year
      if (ended) for (let page = 0; ; page++) {
        const rows = await list(page, false);
        stat.complete = rows.some((a) => listed.has(a.anime_id));
        add(rows);
        if (stat.complete || rows.length < 100) break;
      }
    }
    stat.listed = listed.size;
    if (stat.complete) for (const id of [...have.keys()]) if (!listed.has(id)) { have.delete(id); recs.delete(id); vids.delete(id); } // removed from the site
    for (const [id, l] of listed) if (l.views) state.views[id] = l.views;

    // the accepted edits since the last run (other titles, viewing order... that the listing doesn't show): newest first, stop at the old mark
    const forced = new Set();
    if (!urls.length && state.edits) for (let p = 0; p < 20; p++) {
      const rows = (await api(`/edits/anime?status=accepted&limit=100&offset=${p * 100}`))?.response || [];
      for (const e of rows) if (e.date > state.edits) forced.add(e.anime?.anime_id);
      if (rows.length < 100 || rows[rows.length - 1].date <= state.edits) break;
    }
    state.editsNext = Math.floor(now);

    // 2. section lists, COMPLETE (every page, the plugin's «Ещё» pages through them), cut in files of MIRROR_LIST_CHUNK rows; the season row; the feed
    const feed = (await api('/feed'))?.response?.top_carousel;
    const jobs = SECTIONS.filter((s) => s.q && !s.random).map((s) => ({ q: s.q, max: s.max || Infinity }));
    if (feed?.items?.length) jobs.push({ q: P.seasonQuery(feed), max: Infinity });
    const chunk = P.MIRROR_LIST_CHUNK;
    for (const j of jobs) {
      const rows = [];
      for (let p = 0; p < pages && rows.length < j.max; p++) { // --pages caps it for smoke runs
        const r = (await api(`/anime?limit=100&offset=${p * 100}&${j.q}`))?.response || [];
        rows.push(...r);
        if (r.length < 100) break;
      }
      rows.length = Math.min(rows.length, j.max);
      for (let o = 0; o < rows.length; o += chunk) list[P.listFile(j.q, o)] = rows.slice(o, o + chunk).map(slimItem);
    }
    if (feed?.items?.length) list['feed.json'] = { top_carousel: { season: feed.season, year: feed.year, items: feed.items.map(slimItem) } };

    // 3. full records, each followed by its recommendations and videos when those are missing or old (videos: also when the title is airing)
    const queue = [];
    const queued = new Set();
    const fullIds = planFull(listed, new Map([...have].map(([k, v]) => [k, { rec: v.rec, h: state.h[k] }])), now, 90, forced);
    // videos go with the record while a title airs, and once more when it has finished (the last episodes' skip timings)
    const refresh = new Set(fullIds.filter((id) => status(listed.get(id).item) !== 'released' || (have.has(id) && status(have.get(id).rec) !== 'released')));
    const wantRecs = new Set(planExtra(listed, recs, now, recsTop));
    const wantVids = new Set(planExtra(listed, vids, now, recsTop, refresh));
    for (const id of fullIds) { queue.push(['full', id]); if (wantRecs.delete(id)) queue.push(['recs', id]); if (wantVids.delete(id)) queue.push(['videos', id]); }
    for (const id of wantRecs) queue.push(['recs', id]);
    for (const id of wantVids) queue.push(['videos', id]);
    if (shard) for (let i = queue.length - 1; i >= 0; i--) if (queue[i][1] % shard.n !== shard.k) queue.splice(i, 1);
    stat.left = queue.length;
    for (const [kind, id] of queue) {
      if (clock() / 1000 > deadline) { stat.stopped = 'time budget'; break; }
      if (kind === 'full') {
        const url = listed.get(id).item.anime_url;
        const a = prefetched.get(id) || (await api(`/anime/${url}?need_videos=false`))?.response;
        if (a) {
          const rec = slimRecord(a, now);
          const fresh = !have.get(id);
          have.set(id, { rec, old: !fresh });
          state.h[id] = listed.get(id).h;
          dirtyRec.add(P.recordFile(url));
          stat.full++;
          // a franchise grew: its other parts list the new one in their viewing order
          if (!have.get(id).old) for (const v of rec.viewing_order) {
            const sib = have.get(v.anime_id);
            if (sib && listed.has(v.anime_id) && sib.rec._t < rec._t - 20 * 3600 && !queued.has(v.anime_id)) { queued.add(v.anime_id); queue.push(['full', v.anime_id]); }
          }
        } else log(`no record for ${url}`);
      } else if (kind === 'videos') {
        vids.set(id, { v: slimVideos((await api(`/anime/${id}/videos`))?.response), _t: Math.floor(now) });
        dirtyVids.add(P.videosFile(id));
        stat.videos++;
      } else {
        const pair = {};
        for (const [key, ai] of [['ai', 'true'], ['users', 'false']]) pair[key] = ((await api(`/anime/${id}/recommendations?from_ai=${ai}`))?.response || []).map(slimItem);
        recs.set(id, { ...pair, _t: Math.floor(now) });
        dirtyRecs.add(P.recsFile(id));
        stat.recs++;
      }
      stat.left--;
      forced.delete(id);
      if ((stat.full + stat.recs + stat.videos) % 300 === 0) save(out, have, recs, vids, state, listed, list, now, stat, dirtyRec, dirtyRecs, dirtyVids);
    }
    if (!stat.stopped && !forced.size) state.edits = state.editsNext; // all edited titles refetched: the mark moves
  } catch (e) {
    if (!(e instanceof Fatal)) throw e;
    stat.stopped = e.message;
  }
  save(out, have, recs, vids, state, listed, list, now, stat, dirtyRec, dirtyRecs, dirtyVids);
  return stat;
}

// The shards' --out folders joined into one: the newest record of a title wins, every file written again.
export function merge(out, dirs, now = Date.now() / 1000) {
  const have = new Map(), recs = new Map(), vids = new Map(), state = { v: 1, h: {}, views: {} };
  for (const d of dirs) {
    const s = load(d);
    for (const [id, v] of s.have) if (!have.has(id) || (have.get(id).rec._t || 0) < (v.rec._t || 0)) { have.set(id, v); state.h[id] = s.state.h[id]; }
    for (const [id, v] of s.recs) if (!recs.has(id) || (recs.get(id)._t || 0) < (v._t || 0)) recs.set(id, v);
    for (const [id, v] of s.vids) if (!vids.has(id) || (vids.get(id)._t || 0) < (v._t || 0)) vids.set(id, v);
    Object.assign(state.views, s.state.views);
    if (s.state.edits && !(state.edits >= s.state.edits)) state.edits = s.state.edits;
  }
  const list = {}; // the section lists: every shard fetched the same, the first one's are taken
  for (const f of jsonFiles(join(dirs[0], 'l'))) list[relative(dirs[0], f)] = readJson(f);
  if (existsSync(join(dirs[0], 'feed.json'))) list['feed.json'] = readJson(join(dirs[0], 'feed.json'));
  const all = { has: () => true, clear() {} };
  const stat = { listed: have.size, left: 0, complete: true };
  save(out, have, recs, vids, state, new Map(), list, now, stat, all, all, all);
  return stat;
}

function save(out, have, recs, vids, state, listed, list, now, stat, dirtyRec, dirtyRecs, dirtyVids) {
  const records = [...have.values()].map((v) => v.rec);
  const touched = (packs, dirty, dir) => {
    // a packs file is rewritten when one of its entries changed; a removed title leaves no stale file behind
    const keep = new Set(packs.keys());
    for (const f of jsonFiles(join(out, dir))) if (!keep.has(relative(out, f))) rmSync(f);
    for (const [f, v] of packs) if (dirty.has(f) || !existsSync(join(out, f))) writeJson(join(out, f), v);
    dirty.clear();
  };
  touched(recordPacks(records), dirtyRec, 'a');
  touched(recsPacks(recs), dirtyRecs, 'r');
  touched(videosPacks(vids), dirtyVids, 'v');
  for (const dir of ['i', 's', 'l']) for (const f of jsonFiles(join(out, dir))) rmSync(f);
  const views = (r) => state.views[r.anime_id] || 0;
  for (const files of [indexFiles(records), searchFiles(records, views)]) for (const [f, v] of files) writeJson(join(out, f), v);
  for (const [f, v] of Object.entries(list)) writeJson(join(out, f), v);
  // random pool: the most rated titles that are a show or a film, the list `sort=random` is drawn from
  const pool = records.filter((r) => ['tv', 'movie'].includes(r.type?.alias)).sort((a, b) => views(b) - views(a)).slice(0, 500).map(({ other_titles, episodes, viewing_order, _t, ...item }) => item);
  writeJson(join(out, 'random.json'), pool);
  writeJson(join(out, 'state.json'), state);
  writeJson(join(out, 'manifest.json'), { v: 1, generatedAt: Math.floor(now), listed: stat.listed || records.length, records: records.length,
    recs: recs.size, videos: vids.size, pending: stat.left, complete: stat.complete && stat.left === 0, stopped: stat.stopped || undefined });
}

// ---- CLI ----

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
  const out = arg('out');
  if (arg('merge')) { console.log(JSON.stringify(merge(out, arg('merge').split(',')))); process.exit(0); }
  const sh = /^(\d+)\/(\d+)$/.exec(arg('shard', '') || '');
  if (!out) { console.error('usage: node tools/yani-mirror.mjs --out DIR [--max-minutes 300] [--pages N] [--recs-top N] [--rps 1]'); process.exit(2); }
  const log = (m) => console.error(new Date().toISOString().slice(11, 19), m);
  const api = makeApi({ base: arg('base', 'https://old.yummyani.me/api'), rps: +arg('rps', 1), log });
  const deadline = Date.now() / 1000 + 60 * +arg('max-minutes', 300);
  const stat = await run({ api, out, deadline, urls: arg('urls', '').split(',').filter(Boolean), pages: +arg('pages', Infinity), recsTop: +arg('recs-top', Infinity), log, shard: sh ? { k: +sh[1], n: +sh[2] } : null });
  console.log(JSON.stringify(stat));
  // a run that fetched nothing because the API refused it fails the job; running out of time is normal
  process.exit(stat.stopped && stat.stopped !== 'time budget' && !stat.listed ? 3 : 0);
}
