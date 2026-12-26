// tools/yani-mirror.mjs (diffing, sharding, indexes, a resumable run against a fake API) and the plugin's URL -> mirror file mapping.
import assert from 'node:assert';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P, SECTIONS, slimItem, slimRecord, listHash, planFull, planRecs, slimVideos, indexFiles, searchFiles, recordPacks, run, makeApi, merge } from './yani-mirror.mjs';

// ---- plugin side: which file answers which call ----
const plan = P.mirrorPlan;
assert.deepStrictEqual(plan('/anime/mushoku?need_videos=false'), { kind: 'record', file: P.recordFile('mushoku'), key: 'mushoku' });
assert.match(P.recordFile('mushoku'), /^a\/\d{3}\.json$/);
assert.deepStrictEqual(plan('/anime/123?need_videos=false'), { kind: 'index', file: 'i/id/23.json', key: '123', one: true }); // a reload keeps only the id
assert.deepStrictEqual(plan('/anime/1255/videos'), { kind: 'videos', file: 'v/' + P.pad(1255 % 1024, 4) + '.json', key: '1255' });
assert.deepStrictEqual(plan('/anime/1255/recommendations?from_ai=false'), { kind: 'recs', file: 'r/' + P.pad(1255 % 1024, 4) + '.json', key: '1255', ai: false });
assert.deepStrictEqual(plan('/anime?limit=1&kp_ids=1316571'), { kind: 'index', file: 'i/kp/71.json', key: '1316571' });
assert.strictEqual(plan('/anime?limit=1&shikimori_ids=39535').file, 'i/sh/35.json');
assert.strictEqual(plan('/anime?limit=1&mal_ids=39535').file, 'i/mal/35.json');
assert.strictEqual(plan('/anime?limit=1&kp_ids=0'), null);
assert.deepStrictEqual(plan('/anime?limit=1&sort=random'), { kind: 'random', file: 'random.json', limit: 1 });
assert.deepStrictEqual(plan('/anime?limit=20&offset=40&status=ongoing&sort=views&sort_forward=false'),
  { kind: 'list', file: 'l/status-ongoing-sort-views-sort_forward-false.0.json', limit: 20, offset: 40 });
assert.strictEqual(plan('/anime?limit=20&offset=140&status=ongoing&sort=views&sort_forward=false').file, 'l/status-ongoing-sort-views-sort_forward-false.1.json');
assert.strictEqual(plan('/feed').file, 'feed.json');
assert.strictEqual(plan('/anime?limit=5&q=frieren'), null);
const s = plan('/search?limit=10&q=' + encodeURIComponent('Mushoku Tensei'));
assert.deepStrictEqual([s.kind, s.key, s.limit], ['search', 'mushokutensei', 10]);
assert.strictEqual(s.file, 's/' + '006d' + '0075' + '0073' + '.json'); // "mus"
assert.strictEqual(plan('/search?limit=10&q=ab'), null);
assert.strictEqual(P.normTitle('Ёж: № 2!'), 'еж2');
// every SECTIONS query the menu uses (and the season row) has a list file the crawler writes
for (const sec of SECTIONS.filter((x) => x.q && !x.random)) assert.match(plan(`/anime?limit=20&${sec.q}`).file, /^l\/.+\.0\.json$/);
assert.strictEqual(P.seasonQuery({ season: 4, year: 26 }), 'season=4&from_year=2026&to_year=2026&sort=views&sort_forward=false');
// shards are balanced enough: 3000 urls over 512 shards, none above 3x the mean
const load = {};
for (let i = 0; i < 3000; i++) { const f = P.recordFile('title-number-' + i); load[f] = (load[f] || 0) + 1; }
assert(Math.max(...Object.values(load)) < 3 * 3000 / 512 + 6, 'uneven shards');
const now = 1e9;

// ---- fixtures: API-shaped rows ----
const row = (id, o = {}) => ({ anime_id: id, anime_url: 'url-' + id, title: 'Title ' + id, description: 'long text', poster: { big: '//p/' + id + '.jpg', small: 'x' },
  rating: { average: 7.123456 }, year: 2020, views: 1000 - id, season: 1, type: { alias: 'tv', name: 'Сериал', value: 1 }, anime_status: { alias: 'released' },
  remote_ids: { kp_id: id * 10, shikimori_id: id, myanimelist_id: id, worldart_id: 5 }, genres: [{ id: 1 }], ...o });
const full = (id, o = {}) => ({ ...row(id), other_titles: ['Alt ' + id, 'Mushoku ' + id], episodes: { count: 12, aired: 12, next_date: 0 }, comments_count: 9,
  viewing_order: [{ ...row(1), data: { text: 'adaptation', id: 3 }, user: { x: 1 } }, { ...row(2), data: { text: 'sequel' } }], ...o });

// compaction keeps what the plugin reads and nothing else
const slim = slimRecord(full(2, { creators: [1], random_screenshots: [], studios: [{ id: 4, title: 'S', uri: 'x' }], min_age: { value: 2, title: 'PG', title_long: 'long' }, duration: 24, original: 'Manga' }), 1000);
assert.deepStrictEqual(Object.keys(slim).sort(), ['_t', 'anime_id', 'anime_status', 'anime_url', 'description', 'duration', 'episodes', 'genres', 'min_age', 'original', 'other_titles', 'poster', 'rating', 'remote_ids', 'season', 'studios', 'title', 'type', 'viewing_order', 'views', 'year']);
assert.deepStrictEqual(slim.studios, [{ id: 4, title: 'S' }]);
assert.strictEqual(slim.description, 'long text');
assert.strictEqual(slim.viewing_order[0].data.text, 'adaptation');
assert.deepStrictEqual(slimVideos([{ number: 1, index: 1, duration: 9, iframe_url: 'x', data: { player: 'Плеер Kodik', dubbing: 'A', player_id: 2 }, skips: { opening: { time: 1, length: 2 }, ending: null }, views: 5 },
  { number: 1, data: { player: 'Плеер Aksor', dubbing: 'A' }, skips: {} }]), [{ number: '1', index: 1, duration: 9, data: { player: 'Плеер Kodik', dubbing: 'A' }, skips: { opening: { time: 1, length: 2 }, ending: null } }]);
assert.deepStrictEqual(slim.remote_ids, { kp_id: 20, myanimelist_id: 2, shikimori_id: 2 });
assert.strictEqual(slim.rating, 7.12);
assert.strictEqual(slimItem(row(3)).description, undefined);

// diffing: new first, then changed/edited, then airing > 20 h, then released > 90 days; popular first
const listed = new Map([1, 2, 3, 4, 5, 6].map((id) => [id, { item: slimItem(row(id, id === 5 ? { anime_status: { alias: 'ongoing' } } : {})), h: listHash(row(id)), views: 100 * id }]));
const rec = (t, st = 'released') => ({ rec: { _t: t, anime_status: { alias: st } }, h: '' });
const have = new Map([[1, { ...rec(now), h: listHash(row(1)) }], [2, { ...rec(now), h: 'old' }], [3, { ...rec(now), h: listHash(row(3)) }],
  [4, { ...rec(now - 91 * 86400), h: listHash(row(4)) }], [5, { ...rec(now - 21 * 3600, 'ongoing'), h: listHash(row(5)) }]]);
assert.deepStrictEqual(planFull(listed, have, now, 90, new Set([3])), [6, 3, 2, 5, 4]);
assert.deepStrictEqual(planFull(listed, have, now), [6, 2, 5, 4]);
// list rows that only moved views/rating are not a change
assert.strictEqual(listHash(row(1)), listHash(row(1, { views: 1, rating: { average: 1 } })));
assert.notStrictEqual(listHash(row(1)), listHash(row(1, { title: 'Renamed' })));
assert.deepStrictEqual(planRecs(listed, new Map([[6, { _t: now }], [5, { _t: now - 40 * 86400 }]]), now, 3), [5, 4]);
assert.deepStrictEqual(planRecs(listed, new Map([[6, { _t: now }], [5, { _t: now }], [4, { _t: now }]]), now, 3), []);
assert.deepStrictEqual(planRecs(listed, new Map([[6, { _t: now - 89 * 86400 }], [5, { _t: now }], [4, { _t: now - 91 * 86400 }]]), now, 3), [4]); // released: 90 days
assert.deepStrictEqual(planRecs(listed, new Map([[6, { _t: now }], [5, { _t: now }], [4, { _t: now }]]), now, 3, new Set([5])), [5]);
// an announced title waits a week
const soon = new Map([[1, { item: slimItem(row(1, { anime_status: { alias: 'announcement' } })), h: 'x', views: 1 }]]);
for (const [days, want] of [[6, []], [8, [1]]]) assert.deepStrictEqual(planFull(soon, new Map([[1, { ...rec(now - days * 86400), h: 'x' }]]), now), want);
assert.strictEqual(planRecs(listed, new Map(), now, Infinity).length, 6); // no cap by default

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
const fake = (n, { ban = false, onlyUntil = Infinity, cap = Infinity, noUrl = 0 } = {}) => async (path) => {
  calls.push(path);
  if (ban) throw Object.assign(new Error('403'), { name: 'Fatal' });
  let m;
  if ((m = /^\/anime\?limit=100&offset=(\d+)&sort=id&sort_forward=(\w+)/.exec(path))) {
    const rows = Array.from({ length: n }, (_, i) => row(i + 1, i + 1 === noUrl ? { anime_url: '' } : {}));
    return { response: (m[2] === 'true' ? rows : rows.reverse()).slice(0, cap).slice(+m[1], +m[1] + 100) };
  }
  if (path === '/anime/?need_videos=false') return { response: [row(1)] }; // no url: the API answers with the catalogue
  if ((m = /^\/anime\/(url-\d+)\?need/.exec(path))) return +m[1].slice(4) > onlyUntil ? null : { response: full(+m[1].slice(4)) };
  if (/recommendations/.test(path)) return { response: [row(1), row(2)] };
  if (/^\/anime\/\d+\/videos$/.test(path)) return { response: [{ number: 1, data: { player: 'Kodik', dubbing: 'D' }, skips: { opening: null, ending: null } }, { number: 1, data: { player: 'Other' }, skips: {} }] };
  if (path === '/feed') return { response: { top_carousel: { season: 4, year: 26, items: [row(1)] } } };
  if (path.startsWith('/anime?limit=100')) { const o = +/offset=(\d+)/.exec(path)[1]; return { response: Array.from({ length: o === 0 ? 100 : o === 100 ? 30 : 0 }, (_, i) => row(o + i + 1)) }; } // a list of 130 rows
  if (path.startsWith('/edits')) return { response: [] };
  throw new Error('unexpected ' + path);
};
const out = mkdtempSync(join(tmpdir(), 'yani-'));
// run 1: the time budget ends it after 3 fetches
let ticks = 0;
const r1 = await run({ api: fake(250), out, now: 5000, clock: () => (ticks++ < 4 ? 0 : 1e9) , deadline: 1 });
assert.strictEqual(r1.listed, 250);
assert.strictEqual(r1.stopped, 'time budget');
const m1 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
assert(m1.pending > 200 && !m1.complete, 'unfinished run says so');
// run 2: continues where it stopped, fetches only what is missing
calls.length = 0;
const r2 = await run({ api: fake(250), out, now: 5100 });
assert.strictEqual(r2.stopped, '');
const fetchedFull = calls.filter((c) => c.includes('need_videos')).length;
assert.strictEqual(fetchedFull, 250 - r1.full);
const m2 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
assert.deepStrictEqual([m2.records, m2.complete, m2.recs, m2.videos], [250, true, 250, 250]); // recs and videos for EVERY title
for (const f of ['feed.json', 'random.json', P.listFile(SECTIONS[1].q, 0), P.listFile(SECTIONS[1].q, 100), P.indexFile('kp', 10), P.indexFile('id', 10), P.recsFile(1), P.videosFile(1), P.videosFile(250)]) assert(existsSync(join(out, f)), f);
assert(!existsSync(join(out, P.listFile(SECTIONS[1].q, 200))));
assert.strictEqual(JSON.parse(readFileSync(join(out, P.listFile(SECTIONS[1].q, 100)), 'utf8')).length, 30); // the whole list, not its head
assert.strictEqual(JSON.parse(readFileSync(join(out, P.listFile(SECTIONS.find((x) => x.max).q, 0)), 'utf8')).length, 100); // «Топ 100»: capped at max
assert.deepStrictEqual(JSON.parse(readFileSync(join(out, P.videosFile(1)), 'utf8'))[1].v.map((v) => v.data.player), ['Kodik']); // slimmed to Kodik uploads
// run 3 a day later: nothing changed, released titles are not refetched
calls.length = 0;
const r3 = await run({ api: fake(250), out, now: 5200 + 86400 });
assert.strictEqual(calls.filter((c) => c.includes('need_videos')).length, 0);
assert.strictEqual(r3.full, 0);
// a title that vanished from the listing leaves the mirror
const r4 = await run({ api: fake(249), out, now: 5300 + 86400 });
assert.strictEqual(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).records, 249);
assert(r4.complete);

// the API stops at row `cap`: the newest titles are listed from the other end; a row without a url is left out
const capOut = mkdtempSync(join(tmpdir(), 'yani-cap-'));
const r5 = await run({ api: fake(350, { cap: 200, noUrl: 7 }), out: capOut, now: 6000 });
assert.deepStrictEqual([r5.listed, r5.full, r5.complete], [349, 349, true]);
// more titles than both ends reach, or an empty answer: incomplete, and nothing is removed
const r6 = await run({ api: fake(500, { cap: 200 }), out: capOut, now: 6100 });
assert.strictEqual(r6.complete, false);
const r7 = await run({ api: fake(0), out: capOut, now: 6200 });
assert.strictEqual(r7.complete, false);
assert(JSON.parse(readFileSync(join(capOut, 'manifest.json'), 'utf8')).records >= 349);

// what a day later refetches: airing = record + videos, no recommendations; the day it finishes, the same once more; then nothing
const airOut = mkdtempSync(join(tmpdir(), 'yani-air-'));
const airing = (st) => async (path) => {
  const r = await fake(3)(path), set = (a) => (a.anime_id === 3 ? { ...a, anime_status: { alias: st } } : a);
  return Array.isArray(r?.response) ? { response: r.response.map(set) } : r?.response?.anime_id ? { response: set(r.response) } : r;
};
for (const [day, st, want] of [[0, 'ongoing', [3, 3, 3]], [1, 'ongoing', [1, 0, 1]], [2, 'released', [1, 0, 1]], [3, 'released', [0, 0, 0]]]) {
  const r = await run({ api: airing(st), out: airOut, now: 8000 + day * 86400 });
  assert.deepStrictEqual([r.full, r.recs, r.videos], want, 'day ' + day);
}

// ---- three shards side by side, then joined: the same mirror as one run ----
const shardDirs = [0, 1, 2].map(() => mkdtempSync(join(tmpdir(), 'yani-sh-')));
let shardFull = 0;
for (let k = 0; k < 3; k++) {
  calls.length = 0;
  const r = await run({ api: fake(250), out: shardDirs[k], now: 7000, shard: { k, n: 3 } });
  const ids = calls.filter((c) => c.includes('need_videos')).length;
  assert(ids > 70 && ids < 95, 'a shard fetches about a third: ' + ids);
  shardFull += r.full;
}
assert.strictEqual(shardFull, 250);
const joined = mkdtempSync(join(tmpdir(), 'yani-join-'));
merge(joined, shardDirs, 7100);
const mj = JSON.parse(readFileSync(join(joined, 'manifest.json'), 'utf8'));
assert.deepStrictEqual([mj.records, mj.complete, mj.recs, mj.videos], [250, true, 250, 250]);
for (const f of ['feed.json', 'random.json', P.listFile(SECTIONS[1].q, 0), P.listFile(SECTIONS[1].q, 100), P.indexFile('kp', 10), P.recsFile(1), P.videosFile(1)]) assert(existsSync(join(joined, f)), 'joined ' + f);
// the joined folder carries on as a plain run: nothing left to fetch
calls.length = 0;
await run({ api: fake(250), out: joined, now: 7200 });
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
