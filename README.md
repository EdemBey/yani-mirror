# yani-mirror

Статическое зеркало данных [YummyAnime](https://yummyani.me), которые читают плагины
[lampa-torbox](https://github.com/EdemBey/lampa-torbox) (Lampa в браузере, Docker, LampaX Mobile) и приложение
[LampaX](https://github.com/EdemBey/lampa-native) на ТВ: каталог аниме, «Порядок просмотра», OVA и спешлы,
рекомендации, поиск и подборки.

Адрес: **https://edembey.github.io/yani-mirror/** (GitHub Pages, ветка `yani-data`).

## Зачем

API YummyAnime закрыт WAF: из части сетей он не отвечает вовсе, а в браузер не отдаёт данные из-за CORS.
Зеркало — это обычные JSON-файлы на GitHub Pages. Их можно читать откуда угодно, они отдаются быстро и не
нагружают YummyAnime. Если в зеркале чего-то нет, плагины спрашивают живое API, как раньше.

## Что внутри

Всё на русском: обход идёт с заголовком `Lang: ru`.

| Путь | Что |
|---|---|
| `manifest.json` | дата сборки (`generatedAt`, секунды), сколько тайтлов (`records`) и рекомендаций (`recs`), `complete` |
| `a/NNN.json` | полные записи тайтлов (как `/anime/<url>?need_videos=false`), разложены по хешу `anime_url` |
| `r/NNN.json` | рекомендации (нейросети и зрителей) для самых популярных тайтлов |
| `i/kp`, `i/sh`, `i/mal` | индексы: ID Кинопоиска, Shikimori, MyAnimeList → `anime_url` |
| `s/…` | поиск по названию, по первым трём буквам |
| `l/…` | подборки разделов (сезон, онгоинги, топ, фильмы) — первые страницы |
| `feed.json`, `random.json` | главная YummyAnime и пул для «Случайного» |
| `state.json` | состояние обхода, с него продолжает следующий запуск |

Как имя файла считается из запроса — в `yummyani.js` плагина (блок `MIRROR-PURE`). Краулер берёт эти функции
оттуда же, поэтому зеркало и плагин всегда совпадают.

## Обновление

Каждый день в 03:17 UTC workflow [yani-mirror.yml](.github/workflows/yani-mirror.yml):

1. берёт свежий `yummyani.js` из master lampa-torbox;
2. поднимает Cloudflare WARP (WAF режет IP дата-центров; включено переменной репозитория `YANI_WARP=1`);
3. получает список всего каталога и подробно перезапрашивает только новое, изменённое, онгоинги и записи старше
   25 дней — не чаще 1 запроса в секунду;
4. публикует снимок одним коммитом в ветку `yani-data` (история не копится).

Запустить вручную: Actions → YummyAnime mirror → Run workflow.

## Запуск у себя

Нужен Node 24 и рядом `plugin/yummyani.js` из lampa-torbox:

```sh
mkdir -p plugin && curl -fsSL -o plugin/yummyani.js https://raw.githubusercontent.com/EdemBey/lampa-torbox/master/plugin/yummyani.js
node tools/yani-mirror.mjs --out data --max-minutes 300
```

Через прокси: `HTTPS_PROXY=http://127.0.0.1:8118 NODE_USE_ENV_PROXY=1`. Несколько потоков: `--shard 0/2` и `--shard 1/2`
в разные папки, потом `--merge out0,out1` в одну.

Данные принадлежат YummyAnime; зеркало хранит только то, что нужно плагинам, и обновляется раз в день.
