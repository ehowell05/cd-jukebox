/* Search that runs in the browser, so results change with every letter typed. */

const Search = (() => {
  const norm = (text) => String(text)
    .replace(/[\u00c6\u00e6]/g, "ae").replace(/[\u00d8\u00f8]/g, "o")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\$/g, "s").replace(/&/g, " and ")
    .replace(/['\u2018\u2019`\u00b4.]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
  const squash = (text) => text.replace(/ /g, "");

  /* Letters that must change to turn one word into the other, up to a limit. */
  function typos(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    let before = [], row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        let v = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
        next.push(v);
        best = Math.min(best, v);
      }
      if (best > limit) return limit + 1;
      before = row; row = next;
    }
    return row[b.length];
  }

  function build(discs) {
    const songs = [], albums = [], artistMap = new Map(), words = new Set();
    for (const disc of discs) {
      const artist = norm(disc.artist), album = norm(disc.album), also = norm(disc.also || "");
      const entry = { disc, name: album, artist, hay: ` ${album} ${artist} ${also} `, packed: squash(album) };
      albums.push(entry);
      const key = artist.replace(/^the /, "");
      if (!artistMap.has(key)) artistMap.set(key, { key, label: disc.artist, name: artist, hay: ` ${artist} ${also && artistOnly(disc)} `, packed: squash(key), discs: [] });
      artistMap.get(key).discs.push(disc);
      for (const song of disc.songs) {
        const title = norm(song.title);
        songs.push({ song, disc, name: title, artist, hay: ` ${title} ${artist} ${album} ${also} `, packed: squash(title) });
        for (const w of title.split(" ")) words.add(w);
      }
      for (const w of `${artist} ${album} ${also}`.split(" ")) words.add(w);
    }
    words.delete("");
    const artists = [...artistMap.values()].sort((a, b) => a.key.localeCompare(b.key));
    return { songs, albums, artists, words: [...words] };
  }

  /* "also" holds artist and album as first typed; an artist should only be
     found under other spellings of the artist, not under album names. */
  const artistOnly = (disc) => {
    const typed = norm(disc.also || ""), album = norm(disc.album || "");
    return album && typed.endsWith(album) ? typed.slice(0, -album.length).trim() : "";
  };

  /* For each word typed: what it may stand for. Exact beginnings of words
     first; close spellings only when nothing starts that way. */
  function expand(token, index) {
    if (index.words.some((w) => w.startsWith(token))) return [token];
    if (token.length < 4 || /\d/.test(token)) return [token];
    const limit = token.length >= 8 ? 2 : 1;
    const close = index.words.filter((w) => w.length > 3 && typos(token, w, limit) <= limit);
    return close.length ? close : [token];
  }

  /* "Smooth" should come before "Smooth (Instrumental)". */
  const VERSIONS = /\b(live|instrumental|remix|mix|edit|acoustic|demo|karaoke|dub|reprise)\b/;

  function score(entry, q, packed, groups) {
    const points = match(entry, q, packed, groups);
    return points > 3 && entry.song && VERSIONS.test(entry.name) && !VERSIONS.test(q) ? points - 3 : points;
  }

  function match(entry, q, packed, groups) {
    if (entry.name === q) return 100;
    if (packed.length > 3 && entry.packed === packed) return 96;
    if (entry.name.startsWith(q + " ")) return 88;
    if (entry.name.startsWith(q)) return 84;
    const inName = groups.every((g) => g.some((t) => ` ${entry.name}`.includes(` ${t}`)));
    if (inName) return ` ${entry.name} `.includes(` ${q}`) ? 74 : 66;
    if (groups.every((g) => g.some((t) => entry.hay.includes(` ${t}`)))) {
      // "bohemian queen": some words are in the title, the rest in the artist.
      const some = groups.some((g) => g.some((t) => t.length > 1 && ` ${entry.name}`.includes(` ${t}`)));
      return some ? 60 : 30;
    }
    if (packed.length > 3 && (entry.packed.includes(packed) || squash(entry.artist || "").includes(packed))) return 28;
    return 0;
  }

  function run(index, text) {
    const q = norm(text);
    if (!q) return null;
    const packed = squash(q);
    const groups = q.split(" ").map((t) => expand(t, index));
    const rank = (list, min = 1) => list
      .map((e) => [score(e, q, packed, groups), e])
      .filter((p) => p[0] >= min)
      .sort((a, b) => b[0] - a[0] || a[1].name.length - b[1].name.length || a[1].name.localeCompare(b[1].name));

    const songs = rank(index.songs);
    let albums = rank(index.albums);
    const artists = rank(index.artists, 60);

    if (/^\d{1,3}$/.test(q)) {
      const slot = index.albums.find((e) => e.disc.n === Number(q));
      if (slot) albums = [[92, slot], ...albums.filter((p) => p[1] !== slot)];
    }

    const options = [["artist", artists[0], 0.3], ["song", songs[0], 0.2], ["album", albums[0], 0.1]]
      .filter((o) => o[1])
      .sort((a, b) => b[1][0] + b[2] - (a[1][0] + a[2]));
    const top = options.length ? { type: options[0][0], entry: options[0][1][1] } : null;
    return { q, top, songs: songs.map((p) => p[1]), albums: albums.map((p) => p[1]), artists: artists.map((p) => p[1]) };
  }

  return { norm, build, run };
})();

if (typeof module !== "undefined") module.exports = Search;
