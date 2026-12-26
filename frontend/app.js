/* The screens. Python (app.py) sends the discs and folders in; hearts and
   folder edits go back out through post(). */

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const plural = (n, one, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const norm = Search.norm;

const FAVORITES = "favorites";
const S = {
  discs: [], byNumber: new Map(), index: null, version: null,
  folders: [], serverFolders: [], members: new Map(),
  lookup: { left: 0, waiting: false },
  now: null, recent: load("recent", []), stack: [], scroll: new Map(), albumPart: null,
};

/* --------------------------------------------------- talking to Streamlit */

const client = Math.random().toString(36).slice(2) + Date.now().toString(36);
let ops = [], opId = 0, pollTimer = null;

const send = (type, data = {}) => window.parent.postMessage({ isStreamlitMessage: true, type: "streamlit:" + type, ...data }, "*");
const post = () => send("setComponentValue", { dataType: "json", value: { client, ops, tick: Date.now() } });

window.addEventListener("message", (event) => {
  if (event.data?.type !== "streamlit:render") return;
  const args = event.data.args;
  let dirty = false;

  if (args.version !== S.version) {
    S.version = args.version;
    setCatalog(args.catalog);
    dirty = true;
  }
  ops = ops.filter((op) => op.id > args.saved);
  const before = JSON.stringify(S.folders);
  S.serverFolders = args.folders;
  rebuildFolders();
  dirty = dirty || before !== JSON.stringify(S.folders);

  S.lookup = args.lookup;
  drawLookup();
  clearTimeout(pollTimer);
  if (S.lookup.left > 0) pollTimer = setTimeout(post, S.lookup.waiting ? 20000 : 5000);
  if (dirty) refresh();
});

function setCatalog(catalog) {
  S.discs = catalog.map((d) => ({ ...d, songs: d.songs.map(([title, part, track, ms], i) => ({ title, part, track, ms, i })) }));
  S.byNumber = new Map(S.discs.map((d) => [d.n, d]));
  S.index = Search.build(S.discs);
  if (S.now) S.now = pick(S.now.ref) || null;
}

/* ------------------------------------------------- songs, albums, folders */

const albumName = (d) => d.album || "Album not named yet";
const songRef = (d, s) => ({ key: `s:${d.n}:${s.part}.${s.track}:${norm(s.title)}`, kind: "song", disc: d.n, name: s.title, artist: d.artist, album: d.album, part: s.part, track: s.track });
const albumRef = (d) => ({ key: `a:${d.n}:${norm(d.album || d.artist)}`, kind: "album", disc: d.n, name: d.album, artist: d.artist });
const pickSong = (d, s) => ({ kind: "song", disc: d, song: s, ref: songRef(d, s) });
const pickAlbum = (d) => ({ kind: "album", disc: d, ref: albumRef(d) });

/* A saved item remembers names as well as the slot, so it still points at the
   right CD after discs are moved around in the changer. */
function pick(ref) {
  const here = S.byNumber.get(ref.disc);
  const sameArtist = (d) => norm(d.artist) === norm(ref.artist);
  if (ref.kind === "album") {
    const same = (d) => norm(d.album) === norm(ref.name);
    const d = (here && same(here) && here) || S.discs.find((d) => ref.name && same(d) && sameArtist(d)) || (here && sameArtist(here) && here);
    return d ? pickAlbum(d) : null;
  }
  const title = norm(ref.name);
  const inDisc = (d) => {
    const hits = d.songs.filter((s) => norm(s.title) === title);
    return hits.find((s) => s.part === ref.part && s.track === ref.track) || hits[0];
  };
  for (const d of [here, ...S.discs.filter((d) => sameArtist(d) && d !== here)]) {
    const s = d && inDisc(d);
    if (s) return pickSong(d, s);
  }
  return null;
}

function applyOp(folders, op) {
  const folder = folders.find((f) => f.id === op.folder);
  if (op.op === "create" && !folder) folders.push({ id: op.folder, name: op.name, items: [] });
  else if (op.op === "restore" && !folder) folders.push({ id: op.folder, name: op.name, items: op.items });
  else if (!folder) return;
  else if (op.op === "add") { if (!folder.items.some((i) => i.key === op.item.key)) folder.items.push(op.item); }
  else if (op.op === "remove") folder.items = folder.items.filter((i) => i.key !== op.key);
  else if (op.op === "rename") folder.name = op.name;
  else if (op.op === "delete") folders.splice(folders.indexOf(folder), 1);
}

function rebuildFolders() {
  S.folders = structuredClone(S.serverFolders);
  for (const op of ops) applyOp(S.folders, op);
  S.members = new Map(S.folders.map((f) => [f.id, new Map(f.items.map((i) => [pick(i)?.ref.key ?? i.key, i.key]))]));
}

function change(op) {
  ops.push({ ...op, id: ++opId });
  rebuildFolders();
  post();
  refresh();
}

const isIn = (folderId, key) => S.members.get(folderId)?.has(key) ?? false;
const inOwnFolder = (key) => S.folders.some((f) => f.id !== FAVORITES && isIn(f.id, key));
const folderById = (id) => S.folders.find((f) => f.id === id);
const addTo = (folderId, picked) => change({ op: "add", folder: folderId, item: { ...picked.ref, added: Date.now() } });
const removeFrom = (folderId, key) => change({ op: "remove", folder: folderId, key: S.members.get(folderId).get(key) ?? key });

function createFolder(name) {
  const id = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  change({ op: "create", folder: id, name });
  return id;
}

/* Lately looked up: a convenience kept in this browser only. */
function load(key, fallback) { try { return JSON.parse(localStorage.getItem("jukebox-" + key)) ?? fallback; } catch { return fallback; } }
function keep(key, value) { try { localStorage.setItem("jukebox-" + key, JSON.stringify(value)); } catch { /* private window */ } }

function show(picked) {
  S.now = picked;
  const ref = albumRef(picked.disc);
  S.recent = [ref, ...S.recent.filter((r) => r.key !== ref.key)].slice(0, 12);
  keep("recent", S.recent);
  drawFinder();
  markRow();
}

/* ----------------------------------------------------------- small pieces */

const ICONS = {
  home: '<path d="M3 11.2 12 4l9 7.2V20h-6v-5.5H9V20H3z"/>',
  grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20c.6-4 3.700-6 7.500-6s6.900 2 7.500 6z"/>',
  folder: '<path d="M3 5.500h6.500l2 2.500H21V19H3z"/>',
  addfolder: '<path d="M3 5.500h6.500l2 2.500H21V19H3z"/><path d="M12 10.500v6M9 13.500h6"/>',
  disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.500"/>',
  search: '<circle cx="10.500" cy="10.500" r="6.500"/><path d="m15.500 15.500 5 5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="m14.500 5-7 7 7 7"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  heart: '<path d="M12 20S3.500 15 3.500 9A4.600 4.600 0 0 1 12 6.600 4.600 4.600 0 0 1 20.500 9C20.500 15 12 20 12 20z"/>',
};
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

/* Seven-segment digits, like the front panel of the changer. */
(function drawDigits() {
  const w = 18, h = 32, t = 4, g = 0.55, m = h / 2;
  const seg = {
    a: [[g + 1, 0], [w - g - 1, 0], [w - t - g, t], [t + g, t]],
    d: [[g + 1, h], [w - g - 1, h], [w - t - g, h - t], [t + g, h - t]],
    g: [[t / 2 + g, m], [t + g, m - t / 2], [w - t - g, m - t / 2], [w - t / 2 - g, m], [w - t - g, m + t / 2], [t + g, m + t / 2]],
    f: [[0, g + 1], [t, t + g], [t, m - t / 2 - g], [t / 2, m - g], [0, m - g - 1]],
    e: [[0, h - g - 1], [t, h - t - g], [t, m + t / 2 + g], [t / 2, m + g], [0, m + g + 1]],
    b: [[w, g + 1], [w - t, t + g], [w - t, m - t / 2 - g], [w - t / 2, m - g], [w, m - g - 1]],
    c: [[w, h - g - 1], [w - t, h - t - g], [w - t, m + t / 2 + g], [w - t / 2, m + g], [w, m + g + 1]],
  };
  const lit = ["abcdef", "bc", "abged", "abgcd", "fgbc", "afgcd", "afgedc", "abc", "abcdefg", "abfgcd", ""];
  $("#sprite").innerHTML = lit.map((on, digit) => `<symbol id="n${digit}" viewBox="0 0 ${w} ${h}">` +
    Object.entries(seg).map(([k, pts]) => `<polygon points="${pts.map((p) => p.join(",")).join(" ")}" style="fill:var(--${on.includes(k) ? "lit" : "unlit"})"/>`).join("") + "</symbol>").join("");
})();

function digits(number, places, label) {
  const text = number == null ? "" : String(number);
  const cells = text.padStart(places, " ").split("").map((c, i) => `<use href="#n${c === " " ? 10 : c}" x="${i * 24}" width="18" height="32"/>`).join("");
  return `<svg class="digits" viewBox="-4 0 ${places * 24 + 2} 32" role="img" aria-label="${esc(label)}"><g transform="skewX(-5) translate(1.500 0)">${cells}</g></svg>`;
}
const discTag = (n) => `<span class="tag">${digits(n, 3, "Disc " + n)}</span>`;

const SLEEVES = ["#0f5e5a", "#7a1f2e", "#7d5a0c", "#1e3a6e", "#2f5d3a", "#58305f", "#8f3d24", "#43525d"];
function artUrl(url, size) {
  if (url.includes("mzstatic.com")) return url.replace(/\/\d+x\d+bb\./, `/${size}x${size}bb.`);
  if (url.includes("coverartarchive.org")) return url.replace(/front(-\d+)?$/, size > 250 ? "front-500" : "front-250");
  if (url.includes("dzcdn.net")) return url.replace(/\/\d+x\d+-/, `/${size > 250 ? 500 : 250}x${size > 250 ? 500 : 250}-`);
  return url;
}
/* A plain sleeve with the names printed on it sits under every picture, so a
   missing or blocked cover still looks like a record. */
function art(d, size = 300, title = d.album || d.artist, under = d.album ? d.artist : "") {
  const color = SLEEVES[[...norm(d.artist + d.album)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % SLEEVES.length];
  const img = d.cover ? `<img src="${esc(artUrl(d.cover, size))}" alt="" loading="lazy" decoding="async">` : "";
  return `<span class="art"><span class="sleeve" style="--sleeve:${color}" aria-hidden="true"><b>${esc(title)}</b>${under ? `<i>${esc(under)}</i>` : ""}</span>${img}</span>`;
}
document.addEventListener("error", (e) => { if (e.target.tagName === "IMG") e.target.remove(); }, true);

const ref = (p) => p.kind === "song" ? `${p.disc.n}:${p.song.i}` : `${p.disc.n}`;
const fromRef = (text) => {
  const [n, i] = text.split(":").map(Number);
  const d = S.byNumber.get(n);
  return i === undefined ? pickAlbum(d) : pickSong(d, d.songs[i]);
};
const nameOf = (p) => p.kind === "song" ? p.song.title : albumName(p.disc);

function heart(p) {
  const on = isIn(FAVORITES, p.ref.key);
  return `<button class="icon-btn heart${on ? " on" : ""}" data-act="heart" data-ref="${ref(p)}" aria-pressed="${on}" aria-label="${on ? "Remove from" : "Add to"} Favorites: ${esc(nameOf(p))}" title="${on ? "Remove from Favorites" : "Add to Favorites"}">${icon("heart")}</button>`;
}
function folderButton(p) {
  const on = inOwnFolder(p.ref.key);
  return `<button class="icon-btn filer${on ? " on" : ""}" data-act="file" data-ref="${ref(p)}" aria-label="Choose folders for ${esc(nameOf(p))}" title="Choose folders">${icon("addfolder")}</button>`;
}

const time = (ms) => ms ? `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}` : "";
const artistKey = (name) => norm(name).replace(/^the /, "");
const artistLink = (d) => `<a class="quiet" href="#/artist/${encodeURIComponent(artistKey(d.artist))}">${esc(d.artist)}</a>`;

function tile(d) {
  const p = pickAlbum(d);
  return `<article class="tile"><a class="tile-link" href="#/album/${d.n}" aria-label="${esc(albumName(d))} by ${esc(d.artist)}, disc ${d.n}"><span class="cover">${art(d)}${discTag(d.n)}</span></a>
    <div class="tile-text"><div><h3 class="${d.album ? "" : "unnamed"}">${esc(albumName(d))}</h3><p>${artistLink(d)}</p></div>${heart(p)}</div></article>`;
}

function songRow(d, s) {
  const p = pickSong(d, s);
  return `<li class="row" data-key="${esc(p.ref.key)}"><span class="row-art">${art(d, 100)}</span>
    <div class="row-name"><button class="row-main" data-act="show" data-ref="${ref(p)}">${esc(s.title)}</button><p>${artistLink(d)}</p></div>
    <a class="quiet row-album" href="#/album/${d.n}">${esc(d.album)}</a>
    <span class="row-tools">${heart(p)}${folderButton(p)}</span>${discTag(d.n)}</li>`;
}

function trackRow(d, s) {
  const p = pickSong(d, s);
  return `<li class="row track" data-key="${esc(p.ref.key)}"><span class="row-num">${s.track}</span>
    <div class="row-name"><button class="row-main" data-act="show" data-ref="${ref(p)}">${esc(s.title)}</button></div>
    <span class="row-tools">${heart(p)}${folderButton(p)}</span><span class="row-time">${time(s.ms)}</span></li>`;
}

const grid = (discs) => `<div class="grid">${discs.map(tile).join("")}</div>`;
const list = (rows) => `<ul class="rows">${rows.join("")}</ul>`;
const shelf = (title, discs, link) => discs.length ? `<section class="shelf"><div class="shelf-head"><h2>${esc(title)}</h2>${link ? `<a class="quiet" href="${link}">Show all</a>` : ""}</div><div class="shelf-row">${discs.map(tile).join("")}</div></section>` : "";

/* ---------------------------------------------------------------- screens */

const decadeOf = (d) => d.year ? Math.floor(d.year / 10) * 10 : null;
const decadeName = (y) => y >= 2000 ? `${y}s` : `${y % 100}s`;

/* Home changes every day but not on every click. */
function shuffled(items, salt) {
  let seed = [...(new Date().toDateString() + salt)].reduce((h, c) => (h * 33 + c.charCodeAt(0)) >>> 0, 5381);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function groups(by) {
  const map = new Map();
  for (const d of S.discs) { const k = by(d); if (k) map.set(k, [...(map.get(k) || []), d]); }
  return map;
}

function home() {
  const folders = S.folders.filter((f) => f.items.length || f.id !== FAVORITES).slice(0, 6);
  const quick = folders.length ? `<div class="quick">${folders.map((f) => `<a href="#/folder/${f.id}">${mosaic(f)}<span>${esc(f.name)}</span></a>`).join("")}</div>` : "";
  const recent = S.recent.map((r) => pick(r)?.disc).filter(Boolean);
  const decades = [...groups(decadeOf)].filter(([, d]) => d.length >= 6).sort((a, b) => a[0] - b[0]);
  const genres = [...groups((d) => d.genre)].filter(([g, d]) => d.length >= 6 && g !== "Other").sort((a, b) => b[1].length - a[1].length);
  return quick + shelf("Looked up lately", recent) +
    decades.map(([y, d]) => shelf(`From the ${decadeName(y)}`, shuffled(d, "d" + y).slice(0, 14), `#/albums?decade=${y}`)).join("") +
    genres.map(([g, d]) => shelf(g, shuffled(d, g).slice(0, 14), `#/albums?genre=${encodeURIComponent(g)}`)).join("");
}

const SORTS = {
  artist: ["Artist, A to Z", (a, b) => artistKey(a.artist).localeCompare(artistKey(b.artist)) || (a.year || 9999) - (b.year || 9999) || a.n - b.n],
  album: ["Album, A to Z", (a, b) => norm(a.album || "zzzz").localeCompare(norm(b.album || "zzzz"))],
  disc: ["Disc number", (a, b) => a.n - b.n],
  oldest: ["Oldest first", (a, b) => (a.year || 9999) - (b.year || 9999) || a.n - b.n],
  newest: ["Newest first", (a, b) => (b.year || 0) - (a.year || 0) || a.n - b.n],
};

function albums(params) {
  const genre = params.get("genre") || "", decade = Number(params.get("decade")) || 0, sort = SORTS[params.get("sort")] ? params.get("sort") : "artist";
  const url = (over) => {
    const p = new URLSearchParams(Object.entries({ genre, decade, sort, ...over }).filter(([k, v]) => v && !(k === "sort" && v === "artist")).map(([k, v]) => [k, String(v)]));
    return "#/albums" + (p.size ? "?" + p : "");
  };
  const found = S.discs.filter((d) => (!genre || d.genre === genre) && (!decade || decadeOf(d) === decade)).sort(SORTS[sort][1]);
  const genres = [...groups((d) => d.genre)].sort((a, b) => b[1].length - a[1].length).map(([g]) => g);
  const decades = [...groups(decadeOf).keys()].sort((a, b) => a - b);
  const option = (value, label, now) => `<option value="${esc(value)}"${value === now ? " selected" : ""}>${esc(label)}</option>`;
  return `<div class="page-head"><h1>All albums</h1><p>${plural(found.length, "disc")}</p>
      <div class="selects">
        <label>Years <select data-go>${option(url({ decade: 0 }), "Any", url({}))}${decades.map((y) => option(url({ decade: y }), decadeName(y), url({}))).join("")}</select></label>
        <label>Sort <select data-go>${Object.entries(SORTS).map(([k, [label]]) => option(url({ sort: k }), label, url({}))).join("")}</select></label>
      </div></div>
    <nav class="chips" aria-label="Genre">${["", ...genres].map((g) => `<a href="${esc(url({ genre: g }))}" data-swap class="${g === genre ? "on" : ""}">${esc(g || "All")}</a>`).join("")}</nav>
    ${found.length ? grid(found) : `<p class="empty">No discs match both filters. Choose All to see everything.</p>`}`;
}

const artistTile = (a) => {
  const d = a.discs.find((x) => x.cover) || a.discs[0];
  return `<article class="tile round"><a class="tile-link" href="#/artist/${encodeURIComponent(a.key)}"><span class="cover">${art(d, 300, a.label, "")}</span></a><div class="tile-text"><div><h3><a class="plain" href="#/artist/${encodeURIComponent(a.key)}">${esc(a.label)}</a></h3><p>${plural(a.discs.length, "disc")}</p></div></div></article>`;
};
const artists = () => `<div class="page-head"><h1>Artists</h1><p>${plural(S.index.artists.length, "artist")}</p></div><div class="grid">${S.index.artists.map(artistTile).join("")}</div>`;

function artist(key) {
  const a = S.index.artists.find((x) => x.key === key);
  if (!a) return missing();
  return `<div class="page-head"><h1>${esc(a.label)}</h1><p>${plural(a.discs.length, "disc")}</p></div>${grid([...a.discs].sort(SORTS.oldest[1]))}`;
}

function notes(d) {
  if (!d.album) return "Only the artist is filled in for this disc. Add the album name to the spreadsheet and its songs can be looked up.";
  if (d.from === "none") return S.lookup.left ? "This disc has no songs in the spreadsheet yet. The app is looking for the song list online." : "This disc has no songs in the spreadsheet, and no match was found online.";
  if (d.from === "online") {
    const why = d.sheet_album && norm(d.sheet_album) !== norm(d.album) ? `, because the spreadsheet lists songs from \u201c${esc(d.sheet_album)}\u201d here` : "";
    return `Song list found online${why}. Track numbers can differ from your CD.`;
  }
  if (d.sheet_album) return norm(d.sheet_album) === norm(d.album) ? "The spreadsheet has only part of this album\u2019s song list." : `The spreadsheet lists songs from \u201c${esc(d.sheet_album)}\u201d for this disc, so these may be wrong.`;
  if (d.whole_set) return "This list covers both discs of the set, so a song may be on the other one.";
  return "";
}

function album(n) {
  const d = S.byNumber.get(Number(n));
  if (!d) return missing();
  const p = pickAlbum(d), parts = [...new Set(d.songs.map((s) => s.part))], total = d.songs.reduce((t, s) => t + s.ms, 0), note = notes(d);
  const facts = [d.year, d.genre, d.songs.length && plural(d.songs.length, "song"), total && `${Math.round(total / 60000)} minutes`].filter(Boolean);
  const table = parts.map((part) => `${parts.length > 1 ? `<h2 class="part">CD ${part} of the set</h2>` : ""}${list(d.songs.filter((s) => s.part === part).map((s) => trackRow(d, s)))}`).join("");
  return `<header class="album-head"><span class="cover">${art(d, 600)}</span>
      <div class="album-text"><h1 class="${albumName(d).length > 34 ? "long" : ""}">${esc(albumName(d))}</h1><p class="by">${artistLink(d)}</p><p class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join("")}</p>
      <div class="album-tools"><span class="panel"><span class="panel-label">Disc</span>${digits(d.n, 3, "Disc " + d.n)}</span>${heart(p)}${folderButton(p)}</div></div></header>
    ${note ? `<p class="note">${note}</p>` : ""}${table}`;
}

function mosaic(f) {
  const discs = [...new Set(f.items.map((i) => pick(i)?.disc).filter(Boolean))];
  const some = discs.length >= 4 ? discs.slice(0, 4) : discs.slice(0, 1);
  return `<span class="mosaic${some.length === 4 ? " four" : ""}">${some.length ? some.map((d) => art(d, 150)).join("") : `<span class="mosaic-empty">${icon(f.id === FAVORITES ? "heart" : "folder")}</span>`}</span>`;
}
function folderCount(f) {
  const songs = f.items.filter((i) => i.kind === "song").length, discs = f.items.length - songs;
  return [discs && plural(discs, "album"), songs && plural(songs, "song")].filter(Boolean).join(", ") || "Empty";
}
const folderRow = (f, route) => `<a class="folder${route === f.id ? " on" : ""}" href="#/folder/${f.id}">${mosaic(f)}<span><b>${esc(f.name)}</b><small>${folderCount(f)}</small></span></a>`;

const folders = () => `<div class="page-head"><h1>Your folders</h1><div class="selects"><button class="btn" data-act="new-folder">New folder</button></div></div><div class="folder-page">${S.folders.map((f) => folderRow(f)).join("")}</div>${lookupText() ? `<p class="note">${lookupText()}</p>` : ""}`;

function folder(id) {
  const f = folderById(id);
  if (!f) return missing();
  const items = f.items.map((i) => [i, pick(i)]);
  const discs = items.filter(([i, p]) => p && i.kind === "album").map(([, p]) => p.disc);
  const songs = items.filter(([i, p]) => p && i.kind === "song").map(([, p]) => p);
  const gone = items.filter(([, p]) => !p).map(([i]) => i);
  const empty = id === FAVORITES ? "Nothing here yet. Press the heart next to any song or album to save it here." : "Nothing here yet. Press the folder button next to any song or album, then choose this folder.";
  return `<header class="album-head folder-head">${mosaic(f)}<div class="album-text"><h1>${esc(f.name)}</h1><p class="facts"><span>${folderCount(f)}</span></p>
      ${id === FAVORITES ? "" : `<div class="album-tools"><button class="btn" data-act="rename" data-folder="${id}">Rename</button><button class="btn" data-act="delete" data-folder="${id}">Delete</button></div>`}</div></header>
    ${items.length ? "" : `<p class="empty">${empty}</p>`}
    ${discs.length ? `<h2>Albums</h2>${grid(discs)}` : ""}
    ${songs.length ? `<h2>Songs</h2>${list(songs.map((p) => songRow(p.disc, p.song)))}` : ""}
    ${gone.length ? `<h2>No longer in the jukebox</h2>${list(gone.map((i) => `<li class="row gone"><div class="row-name"><span>${esc(i.name || i.artist)}</span><p>${esc(i.artist)}</p></div><button class="btn" data-act="forget" data-folder="${id}" data-key="${esc(i.key)}">Remove</button></li>`))}` : ""}`;
}

const missing = () => `<p class="empty">That page is not here any more. <a href="#/albums">See all albums</a></p>`;

const LIMIT = { all: 6, songs: 100, albums: 60 };
function search(text, params) {
  const found = Search.run(S.index, text);
  if (!found || !(found.songs.length || found.albums.length || found.artists.length))
    return `<p class="empty">Nothing found for \u201c${esc(text)}\u201d. Try fewer words, or just the first few letters.</p>`;
  const only = params.get("only") || "all", limit = Number(params.get("n")) || LIMIT[only];
  const url = (view, n) => `#/search/${encodeURIComponent(text)}` + (view === "all" ? "" : `?only=${view}${n ? "&n=" + n : ""}`);
  const chips = `<nav class="chips" aria-label="Show">${[["all", "Everything"], ["songs", `Songs ${found.songs.length}`], ["albums", `Albums ${found.albums.length}`]].filter(([k]) => k === "all" || found[k].length).map(([k, label]) => `<a href="${url(k)}" data-swap class="${k === only ? "on" : ""}">${label}</a>`).join("")}</nav>`;
  const more = (total) => total > limit ? `<a class="btn more" data-swap href="${url(only, limit + LIMIT[only])}">Show more</a>` : "";
  const songs = (n) => list(found.songs.slice(0, n).map((e) => songRow(e.disc, e.song)));
  if (only === "songs") return chips + songs(limit) + more(found.songs.length);
  if (only === "albums") return chips + grid(found.albums.slice(0, limit).map((e) => e.disc)) + more(found.albums.length);
  const head = (title, total, shown, view) => `<div class="shelf-head"><h2>${title}</h2>${total > shown ? `<a class="quiet" data-swap href="${url(view)}">Show all ${total}</a>` : ""}</div>`;
  return chips + `<div class="results"><section><h2>Top result</h2>${topCard(found.top)}</section>
      ${found.songs.length ? `<section>${head("Songs", found.songs.length, 6, "songs")}${songs(6)}</section>` : ""}</div>
    ${found.artists.length ? `<section><h2>Artists</h2><div class="grid">${found.artists.slice(0, 7).map(artistTile).join("")}</div></section>` : ""}
    ${found.albums.length ? `<section>${head("Albums", found.albums.length, 14, "albums")}${grid(found.albums.slice(0, 14).map((e) => e.disc))}</section>` : ""}`;
}

function topCard({ type, entry }) {
  if (type === "artist") {
    const d = entry.discs.find((x) => x.cover) || entry.discs[0];
    const tags = [...entry.discs].sort((a, b) => a.n - b.n);
    return `<div class="top-card"><a class="cover-link" href="#/artist/${encodeURIComponent(entry.key)}"><span class="cover round">${art(d, 300, entry.label, "")}</span></a><h3><a class="plain" href="#/artist/${encodeURIComponent(entry.key)}">${esc(entry.label)}</a></h3><p>Artist on ${plural(tags.length, "disc")}</p><div class="tags">${tags.slice(0, 8).map((x) => `<a href="#/album/${x.n}" title="${esc(albumName(x))}">${discTag(x.n)}</a>`).join("")}</div></div>`;
  }
  const p = type === "song" ? pickSong(entry.disc, entry.song) : pickAlbum(entry.disc), d = p.disc;
  return `<div class="top-card"><a class="cover-link" href="#/album/${d.n}"><span class="cover">${art(d)}</span></a>
    <h3>${type === "song" ? `<button class="plain" data-act="show" data-ref="${ref(p)}">${esc(nameOf(p))}</button>` : `<a class="plain" href="#/album/${d.n}">${esc(nameOf(p))}</a>`}</h3>
    <p>${type === "song" ? "Song" : "Album"} by ${artistLink(d)}</p>
    <div class="album-tools"><span class="panel"><span class="panel-label">Disc</span>${digits(d.n, 3, "Disc " + d.n)}${type === "song" ? `<span class="panel-label">Track</span>${digits(p.song.track, 2, "Track " + p.song.track)}` : ""}</span></div><span class="row-tools">${heart(p)}${folderButton(p)}</span></div>`;
}

/* ---------------------------------------------------- drawing the window */

function route() {
  const [path, query] = (location.hash.slice(1) || "/").split("?");
  const [, page = "", arg = ""] = path.split("/");
  return { page, arg: decodeURIComponent(arg), params: new URLSearchParams(query || "") };
}

function draw() {
  if (!S.index) return;
  const { page, arg, params } = route();
  const pages = { "": home, albums: () => albums(params), artists, artist: () => artist(arg), album: () => album(arg), folders, folder: () => folder(arg), search: () => search(arg, params) };
  const view = $("#view");
  view.innerHTML = (pages[page] || missing)();
  view.dataset.page = page;
  const input = $("#q");
  if (page === "search") { if (document.activeElement !== input) input.value = arg; } else input.value = "";
  $("#clear").hidden = !input.value;
  $(".back").disabled = S.stack.length < 2;
  const nav = { "": "home", albums: "albums", artists: "artists", artist: "artists", folders: "folders", folder: "folders" }[page];
  document.querySelectorAll("[data-nav]").forEach((a) => a.toggleAttribute("aria-current", a.dataset.nav === nav));
  $("#side-list").innerHTML = S.folders.map((f) => folderRow(f, page === "folder" ? arg : "")).join("");
  markRow();
}

function drawFinder() {
  const p = S.now, bar = $("#finder");
  bar.classList.toggle("idle", !p);
  const track = p?.kind === "song" ? p.song : null;
  const several = track && new Set(p.disc.songs.map((s) => s.part)).size > 1 && track.part > 1;
  bar.innerHTML = (p ? `<a class="now-art" href="#/album/${p.disc.n}" aria-label="Open ${esc(albumName(p.disc))}">${art(p.disc, 150)}</a>
      <div class="now-text"><b>${esc(nameOf(p))}</b><p>${artistLink(p.disc)}${several ? `<span class="set-note">On CD ${track.part} of the set</span>` : ""}</p></div>
      <span class="row-tools">${heart(p)}${folderButton(p)}</span>` : `<p class="now-hint">Pick a song or an album to see where it is in the changer.</p>`) +
    `<span class="panel"><span class="panel-label">Disc</span>${digits(p?.disc.n, 3, p ? "Disc " + p.disc.n : "No disc chosen")}<span class="panel-label">Track</span>${digits(track?.track, 2, track ? "Track " + track.track : "No track chosen")}</span>`;
}

function markRow() {
  document.querySelectorAll(".row[data-key]").forEach((r) => r.classList.toggle("now", r.dataset.key === S.now?.ref.key && S.now.kind === "song"));
}

const lookupText = () => S.lookup.left ? (S.lookup.waiting ? `Cover search is waiting for the internet. ${plural(S.lookup.left, "disc")} to go.` : `Finding covers and songs online. ${plural(S.lookup.left, "disc")} to go.`) : "";
const drawLookup = () => { $("#lookup").textContent = lookupText(); };

/* Redraw in place after new data arrives, without losing the reader's spot. */
function refresh() {
  const view = $("#view"), top = view.scrollTop;
  const shelves = [...view.querySelectorAll(".shelf-row")].map((s) => s.scrollLeft);
  const active = document.activeElement?.dataset;
  const focus = active?.act && active.ref ? `[data-act="${active.act}"][data-ref="${active.ref}"]` : null;
  const inBar = document.activeElement?.closest?.("#finder") ? "#finder" : "#view";
  draw();
  drawFinder();
  view.scrollTop = top;
  view.querySelectorAll(".shelf-row").forEach((s, i) => { s.scrollLeft = shelves[i] || 0; });
  if (focus) $(`${inBar} ${focus}`)?.focus({ preventScroll: true });
}

function moved() {
  const hash = location.hash || "#/", view = $("#view");
  const goingBack = S.stack.at(-2) === hash;
  if (S.stack.length) S.scroll.set(S.stack.at(-1), view.scrollTop);
  if (goingBack) S.stack.pop(); else if (S.stack.at(-1) !== hash) S.stack.push(hash);
  draw();
  view.scrollTop = goingBack ? S.scroll.get(hash) || 0 : 0;
  const { page, arg } = route();
  if (page === "album" && S.byNumber.has(Number(arg)) && S.now?.disc.n !== Number(arg)) show(pickAlbum(S.byNumber.get(Number(arg))));
}
window.addEventListener("hashchange", moved);

/* Change the address without adding a step to the Back button. */
function swap(hash) {
  history.replaceState(null, "", hash);
  if (S.stack.length) S.stack[S.stack.length - 1] = hash; else S.stack.push(hash);
  draw();
}

/* ------------------------------------------------------- dialogs and toast */

let toastTimer;
function toast(text, label, action) {
  const box = $("#toast");
  box.innerHTML = `<span>${esc(text)}</span>${label ? `<button>${esc(label)}</button>` : ""}`;
  if (label) $("button", box).onclick = () => { box.classList.remove("on"); action(); };
  box.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("on"), 5000);
}

function askName(title, value, button, done) {
  const box = $("#dialog");
  box.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><label class="field">Folder name<input name="name" maxlength="60" value="${esc(value)}" autocomplete="off" required></label><div class="dialog-foot"><button type="button" class="btn" data-act="close">Cancel</button><button class="btn main-btn">${esc(button)}</button></div></form>`;
  $("form", box).onsubmit = (e) => { e.preventDefault(); const name = $("input", box).value.trim(); if (name) { box.close(); done(name); } };
  box.showModal();
  $("input", box).select();
}

function chooseFolders(p) {
  const box = $("#dialog");
  const rows = () => S.folders.map((f) => `<label class="check"><input type="checkbox" value="${f.id}"${isIn(f.id, p.ref.key) ? " checked" : ""}><span>${esc(f.name)}</span></label>`).join("");
  box.innerHTML = `<h2>Folders for ${esc(nameOf(p))}</h2><div class="checks">${rows()}</div>
    <form class="new-line"><label class="field">New folder<input name="name" maxlength="60" autocomplete="off" placeholder="Road trip"></label><button class="btn">Create and add</button></form>
    <div class="dialog-foot"><button class="btn main-btn" data-act="close">Done</button></div>`;
  $(".checks", box).onchange = (e) => e.target.checked ? addTo(e.target.value, p) : removeFrom(e.target.value, p.ref.key);
  $("form", box).onsubmit = (e) => {
    e.preventDefault();
    const input = $("form input", box), name = input.value.trim();
    if (!name) return input.focus();
    addTo(createFolder(name), p);
    input.value = "";
    $(".checks", box).innerHTML = rows();
  };
  box.showModal();
}

/* ---------------------------------------------------------------- actions */

const ACTIONS = {
  show: (el) => show(fromRef(el.dataset.ref)),
  heart(el) {
    const p = fromRef(el.dataset.ref), key = p.ref.key;
    if (isIn(FAVORITES, key)) { removeFrom(FAVORITES, key); toast("Removed from Favorites", "Undo", () => addTo(FAVORITES, p)); }
    else { addTo(FAVORITES, p); toast("Added to Favorites", "Choose folders", () => chooseFolders(p)); }
  },
  file: (el) => chooseFolders(fromRef(el.dataset.ref)),
  "new-folder": () => askName("New folder", "", "Create", (name) => { location.hash = "#/folder/" + createFolder(name); }),
  rename: (el) => askName("Rename folder", folderById(el.dataset.folder).name, "Rename", (name) => change({ op: "rename", folder: el.dataset.folder, name })),
  delete(el) {
    const f = structuredClone(folderById(el.dataset.folder));
    change({ op: "delete", folder: f.id });
    swap("#/folders");
    toast(`Deleted ${f.name}`, "Undo", () => { change({ op: "restore", folder: f.id, name: f.name, items: f.items }); location.hash = "#/folder/" + f.id; });
  },
  forget: (el) => change({ op: "remove", folder: el.dataset.folder, key: el.dataset.key }),
  back: () => { if (S.stack.length > 1) history.back(); },
  clear: () => { const q = $("#q"); q.value = ""; onType(); q.focus(); },
  close: () => $("#dialog").close(),
};

document.addEventListener("click", (e) => {
  const swapLink = e.target.closest("a[data-swap]");
  if (swapLink) { e.preventDefault(); swap(swapLink.getAttribute("href")); return; }
  const el = e.target.closest("[data-act]");
  if (el) { ACTIONS[el.dataset.act](el); return; }
  if (e.target === $("#dialog")) $("#dialog").close();
});
document.addEventListener("change", (e) => { if (e.target.matches("[data-go]")) swap(e.target.value); });

function onType() {
  const text = $("#q").value.trim(), searching = route().page === "search";
  if (!text) { if (searching) swap("#/"); $("#clear").hidden = true; return; }
  const hash = "#/search/" + encodeURIComponent(text);
  if (searching) { swap(hash); $("#view").scrollTop = 0; } else location.hash = hash;
}
$("#q").addEventListener("input", onType);
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && !e.target.matches("input, select")) { e.preventDefault(); $("#q").focus(); }
  if (e.key === "Enter" && e.target.id === "q") e.target.blur();
});

/* ------------------------------------------------------------------ start */

document.querySelectorAll("[data-icon]").forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
S.stack.push(location.hash || "#/");
drawFinder();
send("componentReady", { apiVersion: 1 });
send("setFrameHeight", { height: Math.max(600, window.screen.availHeight) });
