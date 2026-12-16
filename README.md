# Stream Collector

A Windows app that puts the free live TV channels from **Pluto TV**, **Tubi** and **Plex** into one searchable catalog, and lets you watch up to **9 channels at once** in a grid.

- **Live**: every channel in one place, as blocks or as a list (switch with **▦ Blocks / ☰ List** above the channels; the app remembers your choice). Filter by source, category or favorites, and search by channel name, category or what's on now.
- **What's on**: every channel shows the program on now (and, in the list view, what's next). Pluto TV and Tubi publish schedules for all their channels; Plex's public page only includes schedules for some channels, and added sites have none.
- **On Demand**: movies and episodes from every on-demand source in one list, like Live. Tick sources on or off in the sidebar; genres with the same name (Comedy, Horror, Westerns...) are merged across sources, and the search box searches every ticked source. Press **▶ Play** to start a title in a Multiview tile. The number next to a genre is how many sources have it. See "On Demand sources" below for what plays where.
- **Collection channels**: any Internet Archive collection (Feature Films, Classic TV, cartoons and more) can play back to back like a TV channel. Press 📺 next to a collection, or **📺 Play as a channel** above it. The tile moves to the next video when one ends, ⏭ skips ahead, and the app remembers where each channel was.
- **IPTV (test tab)**: kept separate from Live and Guide while it's tested. Its sources:
  - **iptv-org**, a community list of free, publicly available channels from around the world (github.com/iptv-org/iptv). Press ⚙ and pick countries, categories or languages, and only those channels load. Channels on iptv-org's blocklist (removed for copyright/DMCA or adult content) are always left out, closed channels are skipped, and adult (NSFW) channels stay hidden unless you tick the box. With the box ticked, they can be picked as their own **Adult (NSFW)** category and are grouped under it. iptv-org doesn't publish schedules, but you can paste an XMLTV guide address that uses iptv-org channel IDs.
  - **Built-in playlists** (each can be turned off with its box):
    - **Free-TV** (github.com/Free-TV/IPTV): free-to-air channels from around the world. Entries that restream pay channels from private servers (bare IP addresses, known restream hosts, pay-TV brands such as HBO, Canal+, Eleven Sports, FilmBox, AXN or Viasat) are left out, and so are its Pluto TV and YouTube entries.
    - **Australia & NZ (mjh)** (i.mjh.nz): free-to-air channels from Australian and New Zealand broadcasters' own free apps, with their guide. Most only play in Australia or New Zealand.
    - **Optional community playlists** are off by default. Tick a source to load it, then use ⚙ to choose groups. Available lists include Nexonic (all, radio, verified and untested), FreeCastHub, Roku, Pluto TV US, Tubi, Doms9 (TV, Base and Events), Dearbulut (all and sports), Shovo, Aria+ and Aria. Some lists are large or overlap. If you already imported a matching address, your editable copy takes precedence.
  - **Your playlists**: add an M3U/M3U8 playlist by web address or from a file, (gzip-compressed .m3u.gz works too), with an optional XMLTV guide (.xml or .xml.gz). If the playlist names its own guide (url-tvg), that's used automatically. Only add playlists you're allowed to use.
  - **⚙ on each source**: pick which of its groups to show (countries, cities or categories, as the playlist names them). For your own playlists it also changes the name, address and guide, and removes the playlist.
  - **Stream health**: the app checks IPTV streams in the background (2 minutes after the tab loads, then every 6, 8, 10 or 12 hours as you choose (6 by default), checking each stream once per interval, one request at a time per server with a pause between). A check fetches the playlist and the first bit of one video segment, and playing a channel counts as a check too. Each channel shows a dot: green working, amber having trouble, red dead, grey not checked yet. A stream is only called **dead** after failing 4 times in a row over at least 2 days, so short outages don't hide anything. Dead channels are hidden unless you tick **Show dead channels**, and are still checked every 2 days in case they come back. The same channel from several sources (same guide ID, or the same name once case, punctuation, quality tags like HD/4K/720p, bracketed labels and a trailing country code are ignored, as long as the two don't name different countries) becomes one card with every address, the healthiest first, and the tile falls back to the next one. All of this can be turned off in the Stream health panel.
  - **⇩ Export**: saves one merged M3U playlist for other players: all IPTV channels, only the ones shown now (group and search), or only your favorites. Each channel is listed once with its best working address (tvg-id, tvg-name, tvg-logo and group-title kept); backup addresses can be added as extra entries marked "backup". Dead channels are left out. It can also save an XMLTV guide (.xml.gz) next to it with the schedules the app has, linked from the playlist.
  Press **＋ Watch** to add IPTV channels to Multiview. Many IPTV streams go offline or only work in some countries: when a channel has several addresses the tile tries the next one, and if none work it says so.
- **Guide**: a TV-style schedule for the next 6 hours, one row per channel, with a red line at the current time. Filter by source or category, search with the box at the top, and click a program to watch that channel.
- **Multiview**: press **＋ Watch** on channels and switch to the Multiview tab. Click a tile to hear it (only one plays sound at a time). Double-click a tile for full screen. Pick a layout (Auto, 1, 2, 2×2, 3×2, 3×3).
- **Volume**: every Multiview tile has its own mute button and volume slider, so you can hear several channels at once at different levels. Clicking a tile still plays only that one. Volumes are remembered per channel. The **master volume** slider in the Multiview toolbar raises or lowers every tile at once (each tile keeps its own level relative to it), and its speaker button mutes everything.
- **Web player tiles**: channels marked **Web player** (Plex, and added sites whose stream only plays on their own page) load the service's own page in the tile, zoomed to its video (menus, info panels and buttons around the video are hidden). Press ▣ on the tile to see and click the whole page, and press it again to zoom back to the video.
- **Updates**: the installed app checks GitHub for a new release when it starts (and every 6 hours), downloads it in the background, and shows **⟳ Restart to update** at the top. If you close the app instead, the update installs then. The portable exe can't replace itself, so it shows **⬆ Update to …**, which opens the download page. Only published releases count, not test builds.
- **Open in browser**: every channel has a ↗ button that opens it on the service's own website. Channels the app can't play itself (for example DRM-protected Tubi channels) say **Protected** or **Browser** and open there instead.
- Your favorites, the channels in your Multiview and your layout are remembered between runs.

## Easiest way to run it

**Option A: the ready-made app (no setup)**

1. Download `StreamCollector-Portable-1.2.0.exe`.
2. Double-click it. Windows may show "Windows protected your PC" because the app isn't code-signed. Click **More info**, then **Run anyway**.

**Option B: run from the source code**

1. Install **Node.js LTS** from https://nodejs.org (accept the defaults).
2. Unzip the `stream-collector-source.zip` folder somewhere, for example your Documents folder.
3. Double-click **`Start Stream Collector.bat`**. The first run downloads what the app needs (a few minutes), then the app opens. After that it starts in seconds.

**Build your own installer** (optional): double-click **`Build Windows App.bat`**. When it finishes, the `dist` folder opens with a normal installer (`Stream Collector Setup 1.2.0.exe`) and a portable `.exe`.

## What each source uses

The app only uses the public, no-login guides that each service's own website uses. It doesn't sign in for you, skip ads, or get around DRM, and it only re-reads the guides every 30 minutes (press ↻ Refresh to force it).

| Source | How channels are listed | Plays in the app? |
|---|---|---|
| Pluto TV | Pluto's public guide (same one pluto.tv uses) | Yes, all channels (ads included, as on Pluto) |
| Tubi | The channel list on tubitv.com/live and Tubi's public programming feed | Channels without DRM play in the app. DRM-protected channels open on tubitv.com |
| Plex | The channel list on Plex's public live TV page (watch.plex.tv/live-tv) | Yes, in Plex's own web player. Each Plex tile loads the channel's watch.plex.tv page and zooms its video to fill the tile (press ▣ on the tile to see the whole page). Plex's ads play as usual |

### On Demand sources

Choose **All**, **Movies** or **TV Shows** above the source list. The app remembers your choice and applies it to genres, search results and additional pages. TV Shows includes individual episodes. Internet Archive uses its Classic TV collection to identify shows and groups its other video collections under Movies.

| Source | How titles are listed | Plays in the app? |
|---|---|---|
| Internet Archive | archive.org's public search and metadata, limited to its film, TV, cartoon, silent film and Prelinger collections (public-domain and freely licensed) | Yes, as plain video files |
| Pluto TV | Pluto's public on-demand catalog (the same one pluto.tv uses), with search and episodes | Yes, movies and episodes (ads included, as on Pluto) |
| Plex | Free movies and shows by genre. Search looks through Plex's 300 most popular free titles | Uses Plex's own player. If a movie fails to load, try **Plex page in tile** for viewing options or **Open in browser**. A generic loading error doesn't identify the cause. Titles requiring Widevine may need a supported browser. |
| Tubi | Public categories include Recommended TV, British TV, Docuseries, Family Series, Lifestyle TV and Mystery TV. When Tubi returns an empty search page, the app searches popular and recently added titles, TV categories for show searches, and categories browsed in the last 30 minutes. This covers part of Tubi's catalog. | In Tubi's own web player inside the tile (ads included), for titles without DRM. Many Tubi titles use DRM (Widevine), which the app's built-in browser doesn't include; those won't start in the tile, so use ↗ to open them on tubitv.com |

Things to know:

- **Your country matters.** Each service decides what's available where. Tubi live TV only works in some countries. If a source can't be reached, its dot in the sidebar turns red with the reason, and the app keeps showing the last list it loaded.
- **Services change their websites.** If a source suddenly shows 0 channels, it probably changed its guide. The other sources keep working, and the ↗ button still opens channels on the website.
- If a stream won't play in a tile, the tile shows why and offers **Open in browser** and **Retry**.
- Watching many HD channels at once uses a lot of internet. Each tile automatically picks a quality that fits its size.

## Video Finder

Open **Multiview → ＋ Video Finder**. Enter a web address, a direct video link or search terms and press **Go**. Searches go to DuckDuckGo. Use the arrows to go back and forward, or ↻ to reload. The browser is muted. If the video list stays empty, press Play on the page. Each player may need a click.

Press **☆** to bookmark the current page. Click a bookmark to reopen it or **✕** beside it to remove it. Bookmarks store the title and full address locally between sessions, so avoid saving private or temporary links. Closing Video Finder ends the browsing session. Opening a direct media link starts a new scan and clears the previous selections.

Use **Preview** to check a result, select one or more videos, then choose **Add to Multiview**. The grid holds nine tiles. Choose **Auto** layout to see them all. Finder tiles last for this session.

HLS playlists show one result with the available resolutions when the playlist lists them. **Auto** adapts to the tile size and connection. You can also change quality on the tile. Separate MP4 and WebM addresses appear individually.

Video Finder checks embedded frames as well as the main page. Press **↻ Rescan** after playback starts to check again without reloading the page or clearing your selections. If a video plays but no direct link appears, click **＋ Add page as tile**. This reopens the page in Multiview using its own player. You may need to select the video or press Play again.

Detection is best effort. Some ads or video fragments may appear. Videos that require a login, DRM or the original player may fail outside the page. If a link expires, use **Scan again** on the failed tile to find a fresh link.

## Adding your own sites (with automatic rescan)

Under **My sites** in the sidebar, click **＋ Add a site** and paste the address of a page that plays live video.

- The app opens that page in a hidden, muted browser window, finds the live stream the page's own player plays, and adds it to your catalog as a channel. The page title becomes the channel name.
- Tick **Also check pages this page links to on the same site** to pick up several channels from a site's "live channels" page. The app then follows links **on the same site only**, checks at most **25 pages**, pauses between pages, and skips any page the site's `robots.txt` says not to crawl. It never follows links to other sites.
- It ignores ads and short on-demand clips like trailers. It skips streams that are DRM protected or that the site only lets its own page play. If the page has a player like that, the site is still listed and opens in your browser.
- **Automatic rescan:** if a channel from one of your sites stops playing, for example because the site updated its player and the stream moved, the tile shows "Looking for it again…". The app scans that page again and switches to the new stream address. Your favorites and Multiview keep the channel. If no working stream is found, the tile offers **Open in browser**. Pluto TV, Tubi and Plex channels get the same treatment: a failed channel makes the app reload that service's guide once before giving up.
- Press ↻ next to a site to scan it again by hand, or ✕ to remove it.

Only add sites that are allowed to show what they stream. Streams behind a login or DRM can't be added.

## Adding more sources later

Sources are small plug-in files. In the app, click **Add more sources…** in the sidebar. That opens the plug-in folder (`%APPDATA%\Stream Collector\sources`). Copy `examples\example-source.js` there, edit it, and restart the app. The comments in that file explain the two functions a source needs (`listChannels` and `resolveStream`).

Only add sources you are allowed to watch: official free channels, public broadcasters that publish their streams, or your own streams.

## For developers

```
npm install
npm start          # run the app
npm test           # offline tests for the live and on-demand sources and the site scanner
npm run dist       # build installer + portable exe into dist/
```

Code layout:

- `src/main.js`: Electron main process. Window, settings, and the network rules (adds Plex's guest token to plex.tv requests, and lets the local UI read stream playlists).
- `src/scan/`: the site scanner (`siteScan.js`: stream detection, same-site links, robots.txt; `pageLoader.js`: hidden browser window)
- `src/iptv/`: the IPTV tab (`iptvorg.js`: iptv-org's API, blocklist and filters; `m3u.js` and `xmltv.js`: playlist and guide readers; `index.js`: playlists, guides and stream headers).
- `src/vod/`: On Demand sources (`archive.js`, `pluto.js`, `plex.js`, `tubi.js`) and `index.js`, which the main process uses to list, search and play titles.
- `src/sources/`: one adapter per service (`pluto.js`, `tubi.js`, `plex.js`, `sites.js` for My sites) plus `index.js`, which loads built-in and plug-in sources, caches the catalog, and keeps the last good list when a source fails.
- `src/renderer/`: the UI (plain HTML/CSS/JS) and the multiview player, built on hls.js.

## Downloads and builds

Download the Windows installer or portable executable from [GitHub Releases](https://github.com/hawnji/streamcollector/releases/latest).

Pull requests and pushes to `main` run the tests. To release a version, update `package.json` and `package-lock.json` together and include patch notes in `release-notes/v<version>.md` (for example, [v1.6.1](release-notes/v1.6.1.md)). The workflow requires a nonempty notes file and publishes its contents on the GitHub release page alongside both executables and the updater files.

To retry an unpublished version, run **Actions → Release Windows app → Run workflow** on `main`. The workflow does not upload separate Actions artifacts.
