// tools/yani-mirror.mjs (diffing, sharding, indexes, a resumable run against a fake API) and the plugin's URL -> mirror file mapping.
import assert from 'node:assert';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P, SECTIONS, slimItem, slimRecord, listHash, planFull, planRecs, indexFiles, searchFiles, recordPacks, run, makeApi, merge } from './yani-mirror.mjs';

// ---- plugin side: which file answers which call ----
const plan = P.mirrorPlan;
assert.deepStrictEqual(plan('/anime/mushoku?need_videos=false'), { kind: 'record', file: P.recordFile('mushoku'), key: 'mushoku' });
assert.match(P.recordFile('mushoku'), /^a\/\d{3}\.json$/);
assert.strictEqual(plan('/anime/123?need_videos=false'), null); // numeric ids: live only
assert.deepStrictEqual(plan('/anime/1255/recommendations?from_ai=false'), { kind: 'recs', file: 'r/' + P.pad(1255 % 256, 3) + '.json', key: '1255', ai: false });
assert.deepStrictEqual(plan('/anime?limit=1&kp_ids=1316571'), { kind: 'index', file: 'i/kp/71.json', key: '1316571' });
assert.strictEqual(plan('/anime?limit=1&shikimori_ids=39535').file, 'i/sh/35.json');
assert.strictEqual(plan('/anime?limit=1&mal_ids=39535').file, 'i/mal/35.json');
assert.strictEqual(plan('/anime?limit=1&kp_ids=0'), null);
assert.deepStrictEqual(plan('/anime?limit=1&sort=random'), { kind: 'random', file: 'random.json', limit: 1 });
assert.deepStrictEqual(plan('/anime?limit=20&offset=40&status=ongoing&sort=views&sort_forward=false'),
  { kind: 'list', file: 'l/status-ongoing-sort-views-sort_forward-false.json', limit: 20, offset: 40 });
assert.strictEqual(plan('/feed').file, 'feed.json');
assert.strictEqual(plan('/anime?limit=5&q=frieren'), null);
const s = plan('/search?limit=10&q=' + encodeURIComponent('Mushoku Tensei'));
assert.deepStrictEqual([s.kind, s.key, s.limit], ['search', 'mushokutensei', 10]);
assert.strictEqual(s.file, 's/' + '006d' + '0075' + '0073' + '.json'); // "mus"
assert.strictEqual(plan('/search?limit=10&q=ab'), null);
assert.strictEqual(P.normTitle('Ёж: № 2!'), 'еж2');
// every SECTIONS query the menu uses (and the season row) has a list file the crawler writes
for (const sec of SECTIONS.filter((x) => x.q && !x.random)) assert.match(plan(`/anime?limit=20&${sec.q}`).file, /^l\/.+\.json$/);
assert.strictEqual(P.seasonQuery({ season: 4, year: 26 }), 'season=4&from_year=2026&to_year=2026&sort=views&sort_forward=false');
// shards are balanced enough: 3000 urls over 512 shards, none above 3x the mean
const load = {};
for (let i = 0; i < 3000; i++) { const f = P.recordFile('title-number-' + i); load[f] = (load[f] || 0) + 1; }
assert(Math.max(...Object.values(load)) < 3 * 3000 / 512 + 6, 'uneven shards');
// freshness: an airing title's record expires after 36 h, a finished one after 40 days
const now = 1e9;
assert(P.mirrorFresh({ _t: now - 3600, anime_status: { alias: 'ongoing' } }, now));
assert(!P.mirrorFresh({ _t: now - 40 * 3600, anime_status: { alias: 'ongoing' } }, now));
assert(P.mirrorFresh({ _t: now - 30 * 86400, anime_status: { alias: 'released' } }, now));
assert(!P.mirrorFresh({ _t: now - 41 * 86400, anime_status: { alias: 'released' } }, now));
assert(!P.mirrorFresh(undefined, now));

// ---- fixtures: API-shaped rows ----
const row = (id, o = {}) => ({ anime_id: id, anime_url: 'url-' + id, title: 'Title ' + id, description: 'long text', poster: { big: '//p/' + id + '.jpg', small: 'x' },
  rating: { average: 7.123456 }, year: 2020, views: 1000 - id, season: 1, type: { alias: 'tv', name: 'Сериал', value: 1 }, anime_status: { alias: 'released' },
  remote_ids: { kp_id: id * 10, shikimori_id: id, myanimelist_id: id, worldart_id: 5 }, genres: [{ id: 1 }], ...o });
const full = (id, o = {}) => ({ ...row(id), other_titles: ['Alt ' + id, 'Mushoku ' + id], episodes: { count: 12, aired: 12, next_date: 0 }, comments_count: 9,
  viewing_order: [{ ...row(1), data: { text: 'adaptation', id: 3 }, user: { x: 1 } }, { ...row(2), data: { text: 'sequel' } }], ...o });

// compaction keeps what the plugin reads and nothing else
const slim = slimRecord(full(2), 1000);
assert.deepStrictEqual(Object.keys(slim).sort(), ['_t', 'anime_id', 'anime_status', 'anime_url', 'episodes', 'other_titles', 'poster', 'rating', 'remote_ids', 'title', 'type', 'viewing_order', 'year']);
assert.deepStrictEqual(slim.remote_ids, { kp_id: 20, myanimelist_id: 2, shikimori_id: 2 });
assert.deepStrictEqual(slim.viewing_order[0].data, { text: 'adaptation' });
assert.strictEqual(slim.rating, 7.12);
assert.strictEqual(slimItem(row(3)).description, undefined);

// diffing: new first, then changed/edited, then airing > 20 h, then stale; popular first
const listed = new Map([1, 2, 3, 4, 5, 6].map((id) => [id, { item: slimItem(row(id, id === 5 ? { anime_status: { alias: 'ongoing' } } : {})), h: listHash(row(id)), views: 100 * id }]));
const rec = (t, st = 'released') => ({ rec: { _t: t, anime_status: { alias: st } }, h: '' });
const have = new Map([[1, { ...rec(now), h: listHash(row(1)) }], [2, { ...rec(now), h: 'old' }], [3, { ...rec(now), h: listHash(row(3)) }],
  [4, { ...rec(now - 30 * 86400), h: listHash(row(4)) }], [5, { ...rec(now - 21 * 3600, 'ongoing'), h: listHash(row(5)) }]]);
assert.deepStrictEqual(planFull(listed, have, now, 25, new Set([3])), [6, 3, 2, 5, 4]);
assert.deepStrictEqual(planFull(listed, have, now), [6, 2, 5, 4]);
// list rows that only moved views/rating are not a change
assert.strictEqual(listHash(row(1)), listHash(row(1, { views: 1, rating: { average: 1 } })));
assert.notStrictEqual(listHash(row(1)), listHash(row(1, { title: 'Renamed' })));
assert.deepStrictEqual(planRecs(listed, new Map([[6, { _t: now }], [5, { _t: now - 40 * 86400 }]]), now, 3), [5, 4]);

// indexes: lowest anime_id owns a shared kp id; search rows per title prefix, popular first
const recs = [slimRecord(full(7, { remote_ids: { kp_id: 77, shikimori_id: 7, myanimelist_id: 7 } }), now), slimRecord(full(8, { remote_ids: { kp_id: 77, shikimori_id: 8, myanimelist_id: 8 } }), now)];
assert.strictEqual(indexFiles(recs).get(P.indexFile('kp', 77))[77], 'url-7');
assert.strictEqual(indexFiles(recs).get(P.indexFile('sh', 8))[8], 'url-8');
const sf = searchFiles(recs, (r) => (r.anime_id === 8 ? 9 : 1));
const mus = sf.get(P.searchFile('mushoku'));
assert.deepStrictEqual(mus.map((e) => e[0]), ['url-8', 'url-7']); // popular first
assert.deepStrictEqual(mus[0], ['url-8', 2020, 'tv', 'Title 8', 'mushoku8']);
assert.strictEqual(sf.get(P.searchFile('title8')).length, 2); // one row per record and prefix, not per title
assert.strictEqual(recordPacks(recs).size >= 1, true);

// ---- a run against a fake API: resumable, gentle, stops on a ban ----
const calls = [];
const fake = (n, { ban = false, onlyUntil = Infinity } = {}) => async (path) => {
  calls.push(path);
  if (ban) throw Object.assign(new Error('403'), { name: 'Fatal' });
  let m;
  if ((m = /^\/anime\?limit=100&offset=(\d+)&sort=id/.exec(path))) return { response: Array.from({ length: n }, (_, i) => row(i + 1)).slice(+m[1], +m[1] + 100) };
  if ((m = /^\/anime\/(url-\d+)\?need/.exec(path))) return +m[1].slice(4) > onlyUntil ? null : { response: full(+m[1].slice(4)) };
  if (/recommendations/.test(path)) return { response: [row(1), row(2)] };
  if (path === '/feed') return { response: { top_carousel: { season: 4, year: 26, items: [row(1)] } } };
  if (path.startsWith('/anime?limit=100')) return { response: [row(1), row(2)] };
  if (path.startsWith('/edits')) return { response: [] };
  throw new Error('unexpected ' + path);
};
const out = mkdtempSync(join(tmpdir(), 'yani-'));
// run 1: the time budget ends it after 3 fetches
let ticks = 0;
const r1 = await run({ api: fake(250), out, now: 5000, recsTop: 2, clock: () => (ticks++ < 4 ? 0 : 1e9) , deadline: 1 });
assert.strictEqual(r1.listed, 250);
assert.strictEqual(r1.stopped, 'time budget');
const m1 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
assert(m1.pending > 200 && !m1.complete, 'unfinished run says so');
// run 2: continues where it stopped, fetches only what is missing
calls.length = 0;
const r2 = await run({ api: fake(250), out, now: 5100, recsTop: 2 });
assert.strictEqual(r2.stopped, '');
const fetchedFull = calls.filter((c) => c.includes('need_videos')).length;
assert.strictEqual(fetchedFull, 250 - r1.full);
const m2 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
assert.deepStrictEqual([m2.records, m2.complete, m2.recs], [250, true, 2]);
for (const f of ['feed.json', 'random.json', P.listFile(SECTIONS[1].q), P.indexFile('kp', 10), P.recsFile(1)]) assert(existsSync(join(out, f)), f);
// run 3 a day later: nothing changed, released titles are not refetched
calls.length = 0;
const r3 = await run({ api: fake(250), out, now: 5200 + 86400, recsTop: 2 });
assert.strictEqual(calls.filter((c) => c.includes('need_videos')).length, 0);
assert.strictEqual(r3.full, 0);
// a title that vanished from the listing leaves the mirror
const r4 = await run({ api: fake(249), out, now: 5300 + 86400, recsTop: 2 });
assert.strictEqual(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).records, 249);
assert(r4.complete);

// ---- three shards side by side, then joined: the same mirror as one run ----
const shardDirs = [0, 1, 2].map(() => mkdtempSync(join(tmpdir(), 'yani-sh-')));
let shardFull = 0;
for (let k = 0; k < 3; k++) {
  calls.length = 0;
  const r = await run({ api: fake(250), out: shardDirs[k], now: 7000, recsTop: 2, shard: { k, n: 3 } });
  const ids = calls.filter((c) => c.includes('need_videos')).length;
  assert(ids > 70 && ids < 95, 'a shard fetches about a third: ' + ids);
  shardFull += r.full;
}
assert.strictEqual(shardFull, 250);
const joined = mkdtempSync(join(tmpdir(), 'yani-join-'));
merge(joined, shardDirs, 7100);
const mj = JSON.parse(readFileSync(join(joined, 'manifest.json'), 'utf8'));
assert.deepStrictEqual([mj.records, mj.complete, mj.recs], [250, true, 2]);
for (const f of ['feed.json', 'random.json', P.listFile(SECTIONS[1].q), P.indexFile('kp', 10), P.recsFile(1)]) assert(existsSync(join(joined, f)), 'joined ' + f);
// the joined folder carries on as a plain run: nothing left to fetch
calls.length = 0;
await run({ api: fake(250), out: joined, now: 7200, recsTop: 2 });
assert.strictEqual(calls.filter((c) => c.includes('need_videos')).length, 0);

// ---- the API client: 1 req/s, backs off on 5xx, a ban stops it at once ----
const sleeps = [];
const res = (status, body = {}) => ({ status, json: async () => body });
let n = 0;
const apiOk = makeApi({ fetchImpl: async () => (++n < 3 ? res(503) : res(200, { ok: 1 })), sleep: async (ms) => sleeps.push(ms) });
assert.deepStrictEqual(await apiOk('/x'), { ok: 1 });
assert.deepStrictEqual(sleeps.filter((ms) => ms >= 30000), [30000, 60000]);
const apiBan = makeApi({ fetchImpl: async () => res(403), sleep: async () => {} });
await assert.rejects(apiBan('/x'), /banned/);
const apiDown = makeApi({ fetchImpl: async () => res(500), sleep: async () => {}, maxErrors: 3 });
await assert.rejects(apiDown('/x'), /errors in a row/);
assert.strictEqual(await makeApi({ fetchImpl: async () => res(404), sleep: async () => {} })('/x'), null);
assert.strictEqual(await makeApi({ fetchImpl: async () => res(400), sleep: async () => {} })('/x'), null); // a refused slug is skipped, not retried

console.log('yani-mirror ok');
