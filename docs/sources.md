# Sources

`collector/sources.json` is the list the collector walks. It ships identical to
[`config/sources.example.json`](../config/sources.example.json): only public, general-interest sources.
Edit `collector/sources.json` to make it yours (see [CONTRIBUTING](../CONTRIBUTING.md)); the example file stays as the reference.

## Fields

| field | meaning |
|-------|---------|
| `id` | Unique short id. Used in the database, in `source_weights` of `config/interests.yaml` and with `collect.py --only`. |
| `name` | Human-readable name shown on cards. |
| `section` | Feed the items land in: `temka` (startups / products), `news`, `trend` (people and their posts), `repo` (GitHub). |
| `kind` | Parser in `collector/collect.py`: `rss` (RSS 2.0 and Atom), `algolia_showhn`, `hf`, `c7_readme`, `telegram`, `github_new`, `github_trending`, `fazier`, `devhunt`, `uneed`, `tinylaunch`, `tigg`, `xinquji`, `disquiet`, `yc`, `peerlist`. |
| `url` | Feed / page / API URL. |
| `region` | Short code: `world`, `ru`, `eu`, `us`, `asia`, `africa`, `latam`, `mena`. Display labels are set in `config/interests.yaml` (`regions`). |
| `lang` | Language of the content (`en`, `ru`, `zh`, `ja`, `ko`, ...). |
| `where` | `any` - normal source, run by plain `collect.py`. `local` - blocks datacenter/VPS IPs: run it from a home or office connection with `collect.py --where local` (or `scripts/collect_local.sh`). `off` - broken or bot-protected; kept for reference, only runs if named with `--only`. |
| `render` | `true` = the page needs JavaScript and is rendered in headless Chrome (set `CHROME_PATH`). Headless Chrome is rarely available on servers, so these sources are also `where: local`. |
| `rubric` | Optional label for `news` cards. |
| `person` | Optional author name for `trend` cards. |
| `avatar_x` | Optional X/Twitter handle used by the optional `fetch_images.py` to find an avatar. |
| `enrich` | `true` = for new items without a description, open the page and read `og:description` / `og:image`. |
| `max_items` | Cap on items per run (RSS only). |
| `note` | Free-form remark (not used by code). |

## Default sources

| id | name | section | kind | where | render | notes (region/lang first) |
|----|------|---------|------|-------|--------|-------|
| `producthunt` | Product Hunt | temka | rss | any |  | world/en |
| `betalist` | BetaList | temka | rss | any |  | world/en |
| `launchingnext` | Launching Next | temka | rss | off |  | world/en; Returns 403 to scripts from any IP (bot protection); only works in a real browser. Disabled. |
| `reddit_alphabeta` | Reddit r/alphaandbetausers | temka | rss | local |  | world/en; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local). |
| `showhn` | Hacker News — Show HN | temka | algolia_showhn | any |  | world/en |
| `productradar` | Product Radar (RU) | temka | rss | any |  | ru/ru; Descriptions are fetched from each page (enrich). |
| `eu_startups` | EU-Startups | temka | rss | local |  | eu/en; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local). |
| `techcrunch_startups` | TechCrunch Startups | temka | rss | any |  | us/en |
| `techcabal` | TechCabal | temka | rss | any |  | africa/en |
| `launchbaseafrica` | Launch Base Africa | temka | rss | any |  | africa/en |
| `condia` | Condia | temka | rss | any |  | africa/en |
| `techmoran` | TechMoran | temka | rss | any |  | africa/en |
| `wamda` | Wamda | temka | rss | any |  | mena/en |
| `yourstory` | YourStory | temka | rss | any |  | asia/en |
| `inc42` | Inc42 | temka | rss | local |  | asia/en; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local). |
| `et_startups` | ET Startups | temka | rss | any |  | asia/en |
| `indianweb2` | IndianWeb2 | temka | rss | any |  | asia/en |
| `v2ex_create` | V2EX 分享创造 | temka | rss | any |  | asia/zh |
| `appinn` | 小众软件 | temka | rss | any |  | asia/zh |
| `sspai` | 少数派 | temka | rss | any |  | asia/zh |
| `geekpark` | 极客公园 | temka | rss | any |  | asia/zh |
| `pandaily` | Pandaily | temka | rss | any |  | asia/en |
| `technode` | TechNode | temka | rss | any |  | asia/en; Limited to 30 items per run.; max 30 items |
| `techinasia` | Tech in Asia | temka | rss | any |  | asia/en |
| `thebridge` | THE BRIDGE | temka | rss | local |  | asia/ja; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local). |
| `platum` | Platum | temka | rss | any |  | asia/ko |
| `latamlist` | LatamList | temka | rss | any |  | latam/en |
| `ruanyifeng` | 科技爱好者周刊 | temka | rss | any |  | asia/zh |
| `c7_indie` | Chinese independent developers (1c7) | temka | c7_readme | any |  | asia/zh; Parses the Markdown README of the 1c7/chinese-independent-developer repository. |
| `github_new` | GitHub: new repos this week | temka | github_new | any |  | world/en; Uses the GitHub search API; set GITHUB_TOKEN to avoid rate limits. |
| `hf_models` | Hugging Face: trending models | temka | hf | any |  | world/en |
| `hf_spaces` | Hugging Face: trending Spaces | temka | hf | any |  | world/en |
| `ya_webmaster` | Yandex Webmaster blog | news | rss | any |  | ru/ru; rubric: SEO, GEO and AI search |
| `ya_adv` | Yandex Advertising news | news | rss | any |  | ru/ru; rubric: Platform updates |
| `habr_ai` | Habr — AI | news | rss | any |  | ru/ru; rubric: Practice and case studies |
| `habr_seo` | Habr — SEO | news | rss | any |  | ru/ru; rubric: SEO, GEO and AI search |
| `vcru` | vc.ru — all posts | news | rss | any |  | ru/ru; rubric: Practice and case studies |
| `cossa` | Cossa | news | rss | any |  | ru/ru; rubric: AI in advertising and creative |
| `sostav` | Sostav | news | rss | any |  | ru/ru; rubric: Russian market; max 40 items |
| `clickru` | Click.ru blog | news | rss | any |  | ru/ru; rubric: Tips and breakdowns |
| `texterra` | Texterra | news | rss | any |  | ru/ru; rubric: Social media trends |
| `calltouch` | Calltouch blog | news | rss | any |  | ru/ru; rubric: Analytics |
| `sej` | Search Engine Journal | news | rss | any |  | world/en; rubric: SEO, GEO and AI search |
| `ser` | Search Engine Roundtable | news | rss | any |  | world/en; rubric: SEO, GEO and AI search |
| `ahrefs` | Ahrefs blog | news | rss | any |  | world/en; rubric: Tips and breakdowns |
| `smt` | Social Media Today | news | rss | local |  | world/en; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local).; rubric: Platform updates |
| `hootsuite` | Hootsuite blog | news | rss | any |  | world/en; rubric: Social media trends |
| `adweek` | Adweek | news | rss | any |  | world/en; rubric: AI in advertising and creative |
| `bensbites` | Ben's Bites | news | rss | any |  | world/en; rubric: Prompt of the day |
| `smashing` | Smashing Magazine | news | rss | any |  | world/en; rubric: UX and design |
| `uxcollective` | UX Collective | news | rss | any |  | world/en; rubric: UX and design |
| `nngroup` | NN/g | news | rss | any |  | world/en; rubric: UX and design |
| `karpathy` | Andrej Karpathy | trend | rss | any |  | world/en; author: Andrej Karpathy |
| `mollick` | Ethan Mollick | trend | rss | any |  | world/en; author: Ethan Mollick |
| `willison` | Simon Willison | trend | rss | any |  | world/en; author: Simon Willison |
| `swyx` | swyx (Latent Space) | trend | rss | any |  | world/en; author: swyx |
| `godin` | Seth Godin | trend | rss | any |  | world/en; author: Seth Godin |
| `fishkin` | Rand Fishkin | trend | rss | local |  | world/en; Blocks datacenter/VPS IPs; run from a home or office connection (collect --where local).; author: Rand Fishkin |
| `indig` | Kevin Indig | trend | rss | any |  | world/en; author: Kevin Indig |
| `lenny` | Lenny Rachitsky | trend | rss | any |  | world/en; author: Lenny Rachitsky |
| `packy` | Packy McCormick | trend | rss | any |  | world/en; author: Packy McCormick |
| `levels` | Pieter Levels | trend | rss | any |  | world/en; author: Pieter Levels |
| `paulgraham` | Paul Graham | trend | rss | any |  | world/en; author: Paul Graham |
| `ruima` | Rui Ma (Tech Buzz China) | trend | rss | any |  | asia/en; author: Rui Ma |
| `kevinxu` | Kevin Xu (Interconnected) | trend | rss | any |  | asia/en; author: Kevin Xu |
| `zarazhang` | Zara Zhang | trend | rss | any |  | asia/en; author: Zara Zhang |
| `cuvellier` | Max Cuvellier (Africa: The Big Deal) | trend | rss | any |  | africa/en; author: Max Cuvellier |
| `nielsen` | Jakob Nielsen | trend | rss | any |  | world/en; author: Jakob Nielsen |
| `lukew` | Luke Wroblewski | trend | rss | any |  | world/en; author: Luke Wroblewski |
| `kaushik` | Avinash Kaushik | trend | rss | any |  | world/en; author: Avinash Kaushik |
| `fazier` | Fazier | temka | fazier | any |  | world/en |
| `devhunt` | DevHunt | temka | devhunt | any |  | world/en; Descriptions are fetched from each page (enrich). |
| `uneed` | Uneed | temka | uneed | any |  | world/en |
| `tinylaunch` | TinyLaunch | temka | tinylaunch | any |  | world/en |
| `tigg` | 挖互联网 tigg.cc | temka | tigg | any |  | asia/zh; HTML scraper tied to the current site layout. |
| `xinquji` | 新趣集 | temka | xinquji | any |  | asia/zh; HTML scraper tied to the current site layout. |
| `disquiet` | Disquiet | temka | disquiet | any |  | asia/ko |
| `yc_launches` | YC Launches | temka | yc | local | yes | us/en; JS-rendered page: needs headless Chrome (CHROME_PATH). Also blocks datacenter IPs. |
| `peerlist` | Peerlist Launchpad | temka | peerlist | local | yes | world/en; JS-rendered page: needs headless Chrome (CHROME_PATH). Also blocks datacenter IPs. |
| `lilyray` | Lily Ray | trend | rss | any |  | world/en; author: Lily Ray |
| `andrewchen` | Andrew Chen | trend | rss | any |  | world/en; author: Andrew Chen |
| `naval` | Naval | trend | rss | any |  | world/en; author: Naval |
| `shaanpuri` | Shaan Puri (My First Million) | trend | rss | any |  | world/en; Podcast feed; limited to 10 items per run.; author: Shaan Puri; max 10 items |
| `github_trending_daily` | GitHub Trending — daily | repo | github_trending | any |  | world/en; Scrapes github.com/trending HTML. |
| `github_trending_weekly` | GitHub Trending — weekly | repo | github_trending | any |  | world/en; Scrapes github.com/trending HTML. |

## Optional Telegram examples

Telegram channels are personal by nature, so none are enabled by default. Copy entries from
[`config/sources.optional-telegram.example.json`](../config/sources.optional-telegram.example.json)
into `collector/sources.json` if you want them. Channels are read through the public `https://t.me/s/<channel>` preview.

| id | name | section | kind | where | render | notes (region/lang first) |
|----|------|---------|------|-------|--------|-------|
| `tg_vk_ads` | VK Ads (Telegram) | news | telegram | any |  | ru/ru; Public channel scraped via the t.me/s/ web preview. Example only.; rubric: Telegram and VK |
| `tg_durov` | Pavel Durov (Telegram) | news | telegram | any |  | world/ru; Public channel scraped via the t.me/s/ web preview. Example only.; rubric: Telegram and VK |
