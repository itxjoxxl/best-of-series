const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

// ========= ENV (NO HARDCODED KEYS) =========
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const OMDB_API_KEY = process.env.OMDB_API_KEY;

if (!TMDB_API_KEY || !OMDB_API_KEY) {
  throw new Error("Missing TMDB_API_KEY or OMDB_API_KEY env var");
}

// Render provides PORT
const PORT = process.env.PORT ? Number(process.env.PORT) : 7000;

// ========= CONFIG =========
const TMDB_BASE = "https://api.themoviedb.org/3";
const OMDB_BASE = "https://www.omdbapi.com/";

const BEST_OF_LIMIT = Number(process.env.BEST_OF_LIMIT || 12);
const BEST_OF_SEASON_MODE = process.env.BEST_OF_SEASON_MODE || "append"; // "append" or "99"

// Prefilter before OMDb to keep it fast + within caps
const OMDB_CANDIDATE_LIMIT = Number(process.env.OMDB_CANDIDATE_LIMIT || 60);
const TMDB_MIN_VOTE_COUNT = Number(process.env.TMDB_MIN_VOTE_COUNT || 15);

// Filter low-signal IMDb results
const IMDB_MIN_VOTES = Number(process.env.IMDB_MIN_VOTES || 200);

// Concurrency for OMDb calls
const OMDB_CONCURRENCY = Number(process.env.OMDB_CONCURRENCY || 6);

// Cache TTLs (ms)
const META_CACHE_TTL = Number(process.env.META_CACHE_TTL || 6 * 60 * 60 * 1000); // 6 hours
const TMDB_CACHE_TTL = Number(process.env.TMDB_CACHE_TTL || 24 * 60 * 60 * 1000); // 24 hours
const OMDB_CACHE_TTL = Number(process.env.OMDB_CACHE_TTL || 24 * 60 * 60 * 1000); // 24 hours

// ========= SIMPLE IN-MEMORY TTL CACHE =========
class TTLCache {
  constructor() { this.map = new Map(); }
  get(key) {
    const v = this.map.get(key);
    if (!v) return undefined;
    if (Date.now() > v.exp) { this.map.delete(key); return undefined; }
    return v.val;
  }
  set(key, val, ttlMs) {
    this.map.set(key, { val, exp: Date.now() + ttlMs });
  }
}

const metaCache = new TTLCache();
const tmdbCache = new TTLCache();
const omdbCache = new TTLCache();

// ========= HELPERS =========
async function tmdbGet(path, params = {}) {
  const cacheKey = `tmdb:${path}:${JSON.stringify(params)}`;
  const cached = tmdbCache.get(cacheKey);
  if (cached) return cached;

  const url = new URL(TMDB_BASE + path);
  url.searchParams.set("api_key", TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

  const res = await fetch(url.toString(), { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`TMDB ${res.status}: ${await res.text().catch(() => "")}`);

  const data = await res.json();
  tmdbCache.set(cacheKey, data, TMDB_CACHE_TTL);
  return data;
}

function isImdbId(id) { return /^tt\d+$/.test(id); }

async function resolveTmdbTvId(stremioId) {
  if (stremioId.startsWith("tmdb:")) return Number(stremioId.split(":")[1]);
  if (/^\d+$/.test(stremioId)) return Number(stremioId);
  if (isImdbId(stremioId)) {
    const found = await tmdbGet(`/find/${stremioId}`, { external_source: "imdb_id" });
    const tv = found?.tv_results?.[0];
    if (!tv?.id) throw new Error(`Could not resolve IMDb id ${stremioId} to TMDB TV id`);
    return Number(tv.id);
  }
  throw new Error(`Unsupported id format: ${stremioId}`);
}

function img(path, size = "w500") {
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : undefined;
}

function buildSeriesMetaSkeleton(tv, metaId) {
  return {
    id: metaId,
    type: "series",
    name: tv.name,
    poster: img(tv.poster_path, "w500"),
    background: img(tv.backdrop_path, "original"),
    description: tv.overview,
    releaseInfo: tv.first_air_date ? tv.first_air_date.slice(0, 4) : undefined,
    genres: Array.isArray(tv.genres) ? tv.genres.map(g => g.name).filter(Boolean) : undefined
  };
}

function buildEpisodeVideos(metaId, seasonData) {
  const sn = seasonData.season_number;
  const eps = Array.isArray(seasonData.episodes) ? seasonData.episodes : [];
  return eps.map(ep => ({
    id: `${metaId}:${sn}:${ep.episode_number}`,
    title: ep.name || `Episode ${ep.episode_number}`,
    season: sn,
    episode: ep.episode_number,
    overview: ep.overview,
    released: ep.air_date || undefined,
    thumbnail: img(ep.still_path, "w500")
  }));
}

function pickBestOfSeasonNumber(maxSeason) {
  if (BEST_OF_SEASON_MODE === "append") return maxSeason + 1;
  const fixed = Number(BEST_OF_SEASON_MODE);
  return Number.isFinite(fixed) ? fixed : maxSeason + 1;
}

function parseImdbVotes(v) {
  if (!v || v === "N/A") return 0;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function parseImdbRating(v) {
  if (!v || v === "N/A") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function omdbByImdbId(imdbId) {
  if (!imdbId) return null;

  const cached = omdbCache.get(imdbId);
  if (cached) return cached;

  const url = new URL(OMDB_BASE);
  url.searchParams.set("apikey", OMDB_API_KEY);
  url.searchParams.set("i", imdbId);

  const res = await fetch(url.toString(), { headers: { accept: "application/json" } });
  if (!res.ok) return null;

  const data = await res.json().catch(() => null);
  omdbCache.set(imdbId, data, OMDB_CACHE_TTL);
  return data;
}

async function tmdbEpisodeExternalIds(tvId, seasonNumber, episodeNumber) {
  // returns { imdb_id, ... } if present
  return tmdbGet(`/tv/${tvId}/season/${seasonNumber}/episode/${episodeNumber}/external_ids`);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;

  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.max(1, limit) }, () => worker());
  await Promise.all(workers);
  return out;
}

function buildBestOfVideos({ metaId, bestSeasonNumber, ranked }) {
  return ranked.map((r, idx) => {
    const rank = idx + 1;
    const ep = r.ep;

    const ratingNote = r.imdb_rating ? ` • IMDb ${r.imdb_rating.toFixed(1)}` : "";
    return {
      id: `${metaId}:bestof:${rank}`,
      title: `Best Of #${rank}: S${r.season_number}E${r.episode_number} • ${ep.name || "Episode"}${ratingNote}`,
      season: bestSeasonNumber,
      episode: rank,
      overview: ep.overview,
      released: ep.air_date || undefined,
      thumbnail: img(ep.still_path, "w500")
    };
  });
}

// ========= STREMIO ADDON =========
const manifest = {
  id: "org.example.tmdb.bestof.omdb",
  version: "1.0.0",
  name: "TMDB + IMDb (OMDb) Best Of Season",
  description: "Adds a synthetic 'Best Of' season ranked by IMDb ratings (via OMDb).",
  resources: ["meta"],
  types: ["series"],
  catalogs: [],
  idPrefixes: ["tmdb:", "tt"]
};

const builder = new addonBuilder(manifest);

builder.defineMetaHandler(async (args) => {
  const { type, id } = args;
  if (type !== "series") return { meta: null };

  // Cache full meta response (big win)
  const metaCacheKey = `meta:${type}:${id}`;
  const cachedMeta = metaCache.get(metaCacheKey);
  if (cachedMeta) return { meta: cachedMeta };

  const tvId = await resolveTmdbTvId(id);
  const metaId = `tmdb:${tvId}`;

  const tv = await tmdbGet(`/tv/${tvId}`, { language: "en-US" });
  const meta = buildSeriesMetaSkeleton(tv, metaId);

  const seasonNums = (tv.seasons || [])
    .map(s => s.season_number)
    .filter(n => typeof n === "number");

  const maxSeason = seasonNums.length ? Math.max(...seasonNums) : 1;

  const seasonDetailList = await Promise.all(
    seasonNums.map(async (sn) => {
      try { return await tmdbGet(`/tv/${tvId}/season/${sn}`, { language: "en-US" }); }
      catch { return null; }
    })
  );
  const seasons = seasonDetailList.filter(Boolean);

  // Normal episodes
  const episodeVideos = seasons.flatMap(s => buildEpisodeVideos(metaId, s));

  // Candidate pool (prefilter)
  const candidates = [];
  for (const s of seasons) {
    const sn = s.season_number;
    for (const ep of (s.episodes || [])) {
      const vc = typeof ep.vote_count === "number" ? ep.vote_count : 0;
      if (vc < TMDB_MIN_VOTE_COUNT) continue;

      candidates.push({
        season_number: sn,
        episode_number: ep.episode_number,
        tmdb_score: typeof ep.vote_average === "number" ? ep.vote_average : 0,
        tmdb_votes: vc,
        ep
      });
    }
  }

  candidates.sort((a, b) => {
    const ds = (b.tmdb_score ?? 0) - (a.tmdb_score ?? 0);
    if (ds !== 0) return ds;
    return (b.tmdb_votes ?? 0) - (a.tmdb_votes ?? 0);
  });

  const topCandidates = candidates.slice(0, OMDB_CANDIDATE_LIMIT);

  // Enrich with IMDb episode id + OMDb rating
  const enriched = await mapLimit(topCandidates, OMDB_CONCURRENCY, async (c) => {
    let imdbEpisodeId = null;
    try {
      const ext = await tmdbEpisodeExternalIds(tvId, c.season_number, c.episode_number);
      imdbEpisodeId = ext?.imdb_id || null;
    } catch {
      imdbEpisodeId = null;
    }

    let imdb_rating = 0;
    let imdb_votes = 0;

    if (imdbEpisodeId) {
      const omdb = await omdbByImdbId(imdbEpisodeId);
      imdb_rating = parseImdbRating(omdb?.imdbRating);
      imdb_votes = parseImdbVotes(omdb?.imdbVotes);
    }

    return { ...c, imdbEpisodeId, imdb_rating, imdb_votes };
  });

  const imdbRankable = enriched.filter(x => x.imdb_rating > 0 && x.imdb_votes >= IMDB_MIN_VOTES);

  imdbRankable.sort((a, b) => {
    const dr = (b.imdb_rating ?? 0) - (a.imdb_rating ?? 0);
    if (dr !== 0) return dr;
    return (b.imdb_votes ?? 0) - (a.imdb_votes ?? 0);
  });

  const best = imdbRankable.slice(0, BEST_OF_LIMIT);
  const bestSeasonNumber = pickBestOfSeasonNumber(maxSeason);
  const bestOfVideos = buildBestOfVideos({ metaId, bestSeasonNumber, ranked: best });

  meta.videos = [...episodeVideos, ...bestOfVideos];

  metaCache.set(metaCacheKey, meta, META_CACHE_TTL);
  return { meta };
});

// ========= START SERVER (Render-friendly) =========
serveHTTP(builder.getInterface(), { port: PORT })
  .then(() => console.log(`Addon listening on :${PORT} (manifest at /manifest.json)`))
  .catch((err) => {
    console.error("Failed to start addon:", err);
    process.exit(1);
  });