#!/usr/bin/env node
"use strict";

const http = require("http");

function intEnv(name, fallback, min = 0) {
  const raw = process.env[name];
  const n = parseInt(raw ?? String(fallback), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function numEnv(name, fallback, min = 0) {
  const raw = process.env[name];
  const n = Number(raw ?? String(fallback));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function normalizeKeepAlive(value) {
  const v = String(value ?? "").trim();
  if (!v || v === "0") return "0";
  if (/^\d+$/.test(v)) return `${v}s`;
  return v;
}

const PORT = intEnv("LLAMA_PROXY_PORT", 8099, 1);
const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434/api/generate";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "llama3.2:latest";
const OLLAMA_KEEP_ALIVE = normalizeKeepAlive(process.env.OLLAMA_KEEP_ALIVE || "15m");

const AI_CACHE_MAX = intEnv("AI_CACHE_MAX", 250, 1);
const FACTS_CACHE_MAX = intEnv("FACTS_CACHE_MAX", 800, 1);
const FACTS_TTL_MS = intEnv("FACTS_TTL_MS", 24 * 60 * 60 * 1000, 1000);

const ENABLE_RAG = (process.env.ENABLE_RAG || "1") !== "0";
const ENABLE_WIKIDATA = (process.env.ENABLE_WIKIDATA || "1") !== "0";
const ENABLE_WIKI_SONG = (process.env.ENABLE_WIKI_SONG || "1") !== "0";

// Latencia factual optimizada: no esperar siempre a todas las fuentes para empezar a generar
const RAG_TIMEOUT_MS = intEnv("RAG_TIMEOUT_MS", 2000, 100);
const FAST_FACTS_DEADLINE_MS = intEnv("FAST_FACTS_DEADLINE_MS", 1500, 100);
const FAST_FACTS_GOAL = intEnv("FAST_FACTS_GOAL", 1, 1);
const MAX_FACTS = intEnv("MAX_FACTS", 6, 1);

const OLLAMA_TIMEOUT_MS = intEnv("OLLAMA_TIMEOUT_MS", 180000, 1000);
// Ajustes más agresivos para reducir tiempo al primer chunk
const OLLAMA_NUM_PREDICT = intEnv("OLLAMA_NUM_PREDICT", 260, 1);
const OLLAMA_NUM_THREAD = intEnv("OLLAMA_NUM_THREAD", 4, 1);
const OLLAMA_NUM_BATCH = intEnv("OLLAMA_NUM_BATCH", 64, 1);
const OLLAMA_NUM_CTX = intEnv("OLLAMA_NUM_CTX", 1536, 64);

const OLLAMA_OPTIONS = {
  temperature: numEnv("OLLAMA_TEMPERATURE", 0.0, 0),
  top_p: numEnv("OLLAMA_TOP_P", 0.1, 0),
  repeat_penalty: numEnv("OLLAMA_REPEAT_PENALTY", 1.12, 0),
  repeat_last_n: intEnv("OLLAMA_REPEAT_LAST_N", 192, 0),
  num_ctx: OLLAMA_NUM_CTX,
  num_predict: OLLAMA_NUM_PREDICT,
  num_thread: OLLAMA_NUM_THREAD,
  num_batch: OLLAMA_NUM_BATCH
};

// PROMPT DEL SISTEMA OBJETIVO
const SPANISH_SYSTEM_PROMPT = [
  "Eres un asistente experto en música, riguroso, enciclopédico y estrictamente objetivo para una aplicación de alta fidelidad.",
  "Tu objetivo es redactar un comentario informativo completo, natural y continuo basado únicamente en hechos reales y verificados.",
  "Está totalmente prohibido inventar, especular, adornar poéticamente o añadir opiniones, suposiciones o anécdotas que no aparezcan de forma explícita en los hechos de referencia.",
  "Responde siempre en un español claro, formal, preciso y profesional de España.",
  "Si no dispones de datos contrastados suficientes, usa solo los metadatos básicos conocidos, pero no reduzcas artificialmente el comentario final.",
  "Devuelve únicamente el párrafo final limpio; no incluyas notas explicativas, preámbulos ni introducciones.",
  "No hagas resúmenes finales ni reduzcas el comentario al terminar el streaming.",
  "El comentario puede ocupar más de tres líneas si la información disponible lo justifica."
].join(" ");

const MB_BASE = "https://musicbrainz.org/ws/2";
const WIKI_BASE_ES = "https://es.wikipedia.org/api/rest_v1";
const WIKI_BASE_EN = "https://en.wikipedia.org/api/rest_v1";
const WIKIDATA_SPARQL = "https://query.wikidata.org/sparql";

const PENDING_MSG = "Buscando datos verificados sobre esta pista...";

const aiCache = new Map();
const factsCache = new Map();
const inflightRequests = new Map();

/* -------------------- utilidades básicas -------------------- */

function lruSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function lruGet(map, key) {
  if (!map.has(key)) return null;
  const v = map.get(key);
  map.delete(key);
  map.set(key, v);
  return v;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function normalizeSpaces(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function normalizeLooseText(s) {
  return normalizeSpaces(String(s || "").toLowerCase());
}

function aiKeyBase(title, artist, album) {
  return `${normalizeSpaces(title)}|${normalizeSpaces(artist)}|${normalizeSpaces(album)}`;
}

function factsKey(title, artist, album) {
  return `T:${normalizeSpaces(title)}|A:${normalizeSpaces(artist)}|AL:${normalizeSpaces(album)}`;
}

function stripWrappedQuotes(s) {
  let out = String(s || "").trim();
  out = out.replace(/^["'“”指標]+/, "").replace(/["'“”指標]+$/, "").trim();
  return out;
}

function lastSentenceBoundaryIndex(s) {
  return Math.max(
    s.lastIndexOf("."),
    s.lastIndexOf("!"),
    s.lastIndexOf("?"),
    s.lastIndexOf("…")
  );
}

// Detecta si la IA cortó una frase a la mitad y sanea el final
function cleanCommentary(text) {
  let s = stripWrappedQuotes(text || "");

  s = s.replace(/\\"/g, '"').replace(/\\'/g, "'");
  s = s.replace(/"\s*([,.;:!?])/g, "$1");
  s = s.replace(/'\s*([,.;:!?])/g, "$1");
  s = s.replace(/^"+/, "").replace(/"+$/, "");
  s = s.replace(/^'+/, "").replace(/'+$/, "");

  s = normalizeSpaces(s);
  s = s.replace(/^[-•]\s+/gm, "").trim();

  // IMPORTANTE:
  // Antes se recortaba el texto al último punto si Ollama terminaba
  // una frase a medias. Eso hacía que durante el streaming se viera
  // un comentario largo y, al finalizar, se sustituyera por uno corto.
  // Ahora NO se recorta al último punto.
  const maxChars = intEnv("COMMENTARY_MAX_CHARS", 2400, 400);

  if (s.length > maxChars) {
    s = s.slice(0, maxChars).trimEnd();
    if (s && !/[.!?…]$/.test(s)) s += "…";
  }

  return s;
}

function looksBadCommentary(s) {
  const t = normalizeSpaces(String(s || ""));
  if (!t) return true;
  if (t.length < 15) return true;

  const low = t.toLowerCase();
  const bannedMeta = [
    "como modelo de lenguaje",
    "como asistente",
    "no puedo responder",
    "no dispongo de información suficiente"
  ];
  if (bannedMeta.some(x => low.includes(x))) return true;

  return false;
}

/* -------------------- facts helpers -------------------- */

function cleanFactText(text, maxLen = 240) {
  let s = normalizeSpaces(text || "").replace(/\[[^\]]+\]/g, "").trim();
  if (!s) return "";
  if (s.length > maxLen) {
    s = s.slice(0, maxLen);
    const end = lastSentenceBoundaryIndex(s);
    if (end >= 40) s = s.slice(0, end + 1).trim();
  }
  if (s.length < 18) return "";
  return s;
}

function compactUniq(arr, max = MAX_FACTS) {
  const out = [];
  const seen = new Set();
  for (const x of arr || []) {
    const t = normalizeSpaces(x);
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

function dedupeSources(arr) {
  const out = [];
  const seen = new Set();
  for (const src of arr || []) {
    if (!src || !src.url) continue;
    const key = `${src.name || "?"}|${src.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: src.name || "source", url: src.url });
  }
  return out;
}

function scoreFact(title, artist, album, fact) {
  const f = normalizeLooseText(fact);
  const t = normalizeLooseText(title);
  const ar = normalizeLooseText(artist);
  const al = normalizeLooseText(album);

  let score = 0;
  if (t && f.includes(t)) score += 4;
  if (ar && f.includes(ar)) score += 3;
  if (al && f.includes(al)) score += 2;
  if (/\b(canción|song|single|grabación|tema|pista|track)\b/.test(f)) score += 3;
  if (/\b(álbum|album|disco)\b/.test(f)) score += 2;
  if (/fecha|lanzamiento|released|publicado|publicación/.test(f)) score += 2;
  if (/musicbrainz|wikidata|wikipedia/i.test(f)) score += 1;

  return score;
}
function prioritizeFacts(title, artist, album, facts, max = MAX_FACTS) {
  const uniq = compactUniq(facts || [], Math.max(max * 2, 12));
  return uniq
    .map((fact, idx) => ({ fact, idx, score: scoreFact(title, artist, album, fact) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, max)
    .map(x => x.fact);
}

/* -------------------- HTTP helpers -------------------- */

function withTimeout(p, ms, fallback) {
  let timer = null;
  return Promise.race([
    p.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })
  ]);
}

function abortableFetch(url, { timeoutMs, headers } = {}) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs || 1200);
  return fetch(url, { headers, signal: ctrl.signal }).finally(() => clearTimeout(id));
}

function abortablePost(url, { timeoutMs, headers, body } = {}) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs || 1200);
  return fetch(url, { method: "POST", headers, body, signal: ctrl.signal }).finally(() => clearTimeout(id));
}

async function readJsonBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1024 * 96) throw new Error("body too large");
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/* -------------------- llamadas externas (RAG) -------------------- */

async function callOllama(prompt) {
  const response = await abortablePost(OLLAMA_URL, {
    timeoutMs: OLLAMA_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      system: SPANISH_SYSTEM_PROMPT,
      prompt,
      stream: false,
      keep_alive: OLLAMA_KEEP_ALIVE,
      options: OLLAMA_OPTIONS
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`ollama http ${response.status}${detail ? " - " + detail.slice(0, 200) : ""}`);
  }

  const data = await response.json();
  const text = (data && typeof data.response === "string" && data.response.trim()) || "";
  if (!text) throw new Error("ollama empty response");
  return cleanCommentary(text);
}

async function fetchMbJson(url) {
  const r = await abortableFetch(url, {
    timeoutMs: Math.min(RAG_TIMEOUT_MS, 900),
    headers: {
      "User-Agent": "llama-commentary-proxy/4.0 (local)",
      "Accept": "application/json"
    }
  });
  if (!r.ok) throw new Error(`musicbrainz http ${r.status}`);
  return r.json();
}

async function fetchMusicBrainzRich({ title, artist, album }) {
  const facts = [];
  const sources = [];

  function addFact(x) {
    const t = cleanFactText(x);
    if (t) facts.push(t);
  }

  function addSource(name, url) {
    if (!url) return;
    sources.push({ name, url });
  }

  if (artist && title) {
    const url = `${MB_BASE}/recording/?query=${encodeURIComponent(`recording:"${title}" AND artist:"${artist}"`)}&fmt=json&limit=3`;
    try {
      const j = await fetchMbJson(url);
      addSource("MusicBrainz", url);
      const rec = (j.recordings || [])[0];
      if (rec) {
        if (rec.first-release-date) {
          addFact(`MusicBrainz sitúa una primera fecha de publicación para esta grabación en ${rec["first-release-date"]}.`);
        }
        if (Array.isArray(rec.releases) && rec.releases[0]?.title) {
          addFact(`MusicBrainz vincula esta grabación con publicaciones asociadas al título ${rec.releases[0].title}.`);
        }
        if (rec.length) {
          const secs = Math.round(rec.length / 1000);
          if (secs > 0) addFact(`La duración registrada en MusicBrainz ronda los ${secs} segundos.`);
        }
      }
    } catch {}
  }

  if (artist && album) {
    const url = `${MB_BASE}/release-group/?query=${encodeURIComponent(`releasegroup:"${album}" AND artist:"${artist}"`)}&fmt=json&limit=3`;
    try {
      const j = await fetchMbJson(url);
      addSource("MusicBrainz", url);
      const rg = (j["release-groups"] || [])[0];
      if (rg) {
        if (rg["first-release-date"]) {
          addFact(`MusicBrainz asigna al álbum ${album} una primera fecha de publicación en ${rg["first-release-date"]}.`);
        }
        if (rg["primary-type"]) {
          addFact(`MusicBrainz clasifica ${album} como ${rg["primary-type"].toLowerCase()}.`);
        }
      }
    } catch {}
  }

  return {
    facts: compactUniq(facts, 4),
    sources: dedupeSources(sources)
  };
}

async function fetchSummary(title, base) {
  const url = `${base}/page/summary/${encodeURIComponent(title)}`;
  const r = await abortableFetch(url, {
    timeoutMs: Math.min(RAG_TIMEOUT_MS, 900),
    headers: {
      "User-Agent": "llama-commentary-proxy/4.0 (local)",
      "Accept": "application/json"
    }
  });
  if (!r.ok) return null;
  const j = await r.json();
  if (!j || !j.extract) return null;
  return {
    title: j.title || title,
    extract: String(j.extract || ""),
    pageUrl: j?.content_urls?.desktop?.page || j?.content_urls?.mobile?.page || url
  };
}

async function fetchWikipediaMini({ title, artist, album }) {
  const facts = [];
  const sources = [];
  const seenSources = new Set();

  const norm = x => normalizeLooseText(x);

  function addSource(name, url) {
    const key = `${name}|${url}`;
    if (seenSources.has(key)) return;
    seenSources.add(key);
    sources.push({ name, url });
  }

  function pushFactsFromExtract(prefix, extract, maxLen) {
    const s = cleanFactText(`${prefix}: ${extract}`, maxLen);
    if (!s) return;
    facts.push(s);
  }

  function isDisambiguation(sum) {
    const x = `${sum?.title || ""} ${sum?.extract || ""}`;
    return /may refer to|puede referirse a|puede hacer referencia a|puede aludir a/i.test(x);
  }

  function isRelevantSong(sum) {
    if (!sum || isDisambiguation(sum)) return false;
    const hay = norm(`${sum.title || ""} ${sum.extract || ""}`);
    const t = norm(title);
    if (!t || !hay.includes(t)) return false;
    if (artist) {
      const ar = norm(artist);
      if (!hay.includes(ar)) return false;
    }
    return /song|single|track|cancion|canción|tema|sencillo|recorded|grabada/i.test(sum.extract || "");
  }

  function isRelevantAlbum(sum) {
    if (!sum || isDisambiguation(sum)) return false;
    const hay = norm(`${sum.title || ""} ${sum.extract || ""}`);
    const al = norm(album);
    if (!al || !hay.includes(al)) return false;
    if (artist) {
      const ar = norm(artist);
      if (!hay.includes(ar)) return false;
    }
    return /album|álbum|disco|studio album/i.test(sum.extract || "");
  }
    async function firstRelevant(candidates, checker) {
    const seen = new Set();
    for (const candidate of candidates.filter(Boolean)) {
      const key = norm(candidate);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      let sum = await fetchSummary(candidate, WIKI_BASE_ES).catch(() => null);
      if (sum && checker(sum)) return sum;
      sum = await fetchSummary(candidate, WIKI_BASE_EN).catch(() => null);
      if (sum && checker(sum)) return sum;
    }
    return null;
  }

  const tasks = [];

  if (ENABLE_WIKI_SONG && title && artist) {
    tasks.push((async () => {
      const songCandidates = [
        `${title} (${artist} song)`,
        `${title} (${artist} canción)`,
        `${title} (${artist})`,
        `${title} (song)`,
        title
      ];
      const sum = await firstRelevant(songCandidates, isRelevantSong);
      if (sum) {
        addSource("Wikipedia", sum.pageUrl);
        pushFactsFromExtract("Wikipedia de la canción", sum.extract, 300);
      }
    })());
  }

  if (album) {
    tasks.push((async () => {
      const albumCandidates = [
        `${album} (${artist} album)`,
        `${album} (${artist} álbum)`,
        `${album} (album)`,
        album
      ];
      const sum = await firstRelevant(albumCandidates, isRelevantAlbum);
      if (sum) {
        addSource("Wikipedia", sum.pageUrl);
        pushFactsFromExtract("Wikipedia del álbum", sum.extract, 320);
      }
    })());
  }

  await Promise.allSettled(tasks);

  if (artist && !album && facts.length < 3) {
    let sum = await fetchSummary(artist, WIKI_BASE_ES).catch(() => null);
    if (!sum) sum = await fetchSummary(artist, WIKI_BASE_EN).catch(() => null);
    if (sum && !isDisambiguation(sum)) {
      addSource("Wikipedia", sum.pageUrl);
      pushFactsFromExtract("Wikipedia del artista", sum.extract, 250);
    }
  }

  return {
    facts: compactUniq(facts.filter(Boolean), 8),
    sources: dedupeSources(sources)
  };
}

async function fetchWikidataMini({ title }) {
  if (!ENABLE_WIKIDATA || !title) return { facts: [], sources: [] };

  const headers = {
    Accept: "application/sparql+json",
    "User-Agent": "llama-commentary-proxy/4.0 (local)"
  };

  const safeTitle = String(title).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const query = `
SELECT ?publicationDate ?genreLabel WHERE {
  { ?work rdfs:label "${safeTitle}"@en . } UNION { ?work rdfs:label "${safeTitle}"@es . }
  OPTIONAL { ?work wdt:P577 ?publicationDate . }
  OPTIONAL { ?work wdt:P136 ?genre . }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "es,en". }
}
LIMIT 2`.trim();

  const url = `${WIKIDATA_SPARQL}?query=${encodeURIComponent(query)}`;
  const r = await abortableFetch(url, { timeoutMs: Math.min(RAG_TIMEOUT_MS, 700), headers });
  if (!r.ok) return { facts: [], sources: [] };

  const j = await r.json();
  const rows = j?.results?.bindings || [];
  if (!rows.length) return { facts: [], sources: [] };

  const facts = [];
  for (const row of rows) {
    const pub = row.publicationDate?.value;
    const gen = row.genreLabel?.value;
    if (pub) facts.push(cleanFactText(`Wikidata recoge una fecha de publicación: ${pub.slice(0, 10)}.`));
    if (gen) facts.push(cleanFactText(`Género en Wikidata: ${gen}.`));
  }

  return {
    facts: compactUniq(facts.filter(Boolean), 3),
    sources: [{ name: "Wikidata", url }]
  };
}

async function getFacts({ title, artist, album, fast = false }) {
  if (!ENABLE_RAG) return { facts: [], sources: [] };

  const k = factsKey(title, artist, album);
  const cached = lruGet(factsCache, k);
  if (cached && Date.now() - cached.t < FACTS_TTL_MS) return cached;

  const tasks = [
    fetchMusicBrainzRich({ title, artist, album }).catch(() => ({ facts: [], sources: [] })),
    fetchWikipediaMini({ title, artist, album }).catch(() => ({ facts: [], sources: [] })),
    fetchWikidataMini({ title }).catch(() => ({ facts: [], sources: [] }))
  ];

  if (!fast) {
    const [mb, wk, wd] = await Promise.all(tasks);

    const mergedFacts = compactUniq(
      [ ...(mb.facts || []), ...(wk.facts || []), ...(wd.facts || []) ],
      Math.max(MAX_FACTS * 2, 12)
    );

    const prioritized = prioritizeFacts(title, artist, album, mergedFacts, MAX_FACTS);
    const out = {
      t: Date.now(),
      facts: prioritized,
      sources: dedupeSources([ ...(mb.sources || []), ...(wk.sources || []), ...(wd.sources || []) ])
    };

    lruSet(factsCache, k, out, FACTS_CACHE_MAX);
    return out;
  }
    const started = tasks.map(p => p.then(r => r).catch(() => ({ facts: [], sources: [] })));
  const settled = [];
  const deadline = Date.now() + FAST_FACTS_DEADLINE_MS;

  while (started.length && Date.now() < deadline) {
    const remain = Math.max(20, deadline - Date.now());
    const wrapped = started.map((p, i) => p.then(v => ({ i, v })));
    const winner = await withTimeout(Promise.race(wrapped), remain, null);
    if (!winner) break;

    settled.push(winner.v);
    started.splice(winner.i, 1);

    const merged = compactUniq(settled.flatMap(x => x.facts || []), 12);
    const prioritized = prioritizeFacts(title, artist, album, merged, MAX_FACTS);

    if (prioritized.length >= FAST_FACTS_GOAL) {
      const out = {
        t: Date.now(),
        facts: prioritized,
        sources: dedupeSources(settled.flatMap(x => x.sources || []))
      };
      lruSet(factsCache, k, out, FACTS_CACHE_MAX);
      return out;
    }
  }

  const mergedFacts = compactUniq(
    settled.flatMap(x => x.facts || []),
    12
  );

  const prioritized = prioritizeFacts(
    title,
    artist,
    album,
    mergedFacts,
    Math.min(MAX_FACTS, Math.max(FAST_FACTS_GOAL, 2))
  );

  const out = {
    t: Date.now(),
    facts: prioritized,
    sources: dedupeSources(settled.flatMap(x => x.sources || []))
  };

  lruSet(factsCache, k, out, FACTS_CACHE_MAX);
  return out;
}

/* -------------------- Procesamiento y Normalización de Texto -------------------- */

function loroEnMonthToEs(month) {
  const map = {
    january: "enero", february: "febrero", march: "marzo", april: "abril",
    may: "mayo", june: "junio", july: "julio", august: "agosto",
    september: "septiembre", october: "octubre", november: "noviembre", december: "diciembre"
  };
  return map[String(month || "").toLowerCase()] || month;
}

function loroTranslateEnglishDatesToSpanish(v) {
  let s = String(v || "");
  s = s.replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/gi, (_m, mon, d, y) => {
    return `${parseInt(d, 10)} de ${loroEnMonthToEs(mon)} de ${y}`;
  });
  s = s.replace(/\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi, (_m, d, mon, y) => {
    return `${parseInt(d, 10)} de ${loroEnMonthToEs(mon)} de ${y}`;
  });
  return s;
}

function loroFixCommentaryArtifacts(v) {
  return String(v || "")
    .replace(/^["“”指标]+|["“”指标]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function loroScrubEnglishLeaks(v) {
  let s = String(v || "");
  s = loroTranslateEnglishDatesToSpanish(s);
  s = s
    .replace(/\bthe\s+American\s+rock\s+band\b/gi, "la banda estadounidense de rock")
    .replace(/\bthe\s+English\s+rock\s+band\b/gi, "la banda inglesa de rock")
    .replace(/\bwas\s+released\s+on\b/gi, "fue lanzado el")
    .replace(/\bwas\s+released\s+in\b/gi, "fue lanzado en")
    .replace(/\bis\s+a\s+song\s+by\b/gi, "es una canción de");
  return s;
}

function baseMetadataLine(track) {
  const title = normalizeSpaces(track.title);
  const artist = normalizeSpaces(track.artist);
  const album = normalizeSpaces(track.album);

  const chunks = [];
  if (title) chunks.push(`Título: ${title}.`);
  if (artist) chunks.push(`Artista: ${artist}.`);
  if (album) chunks.push(`Álbum: ${album}.`);
  return chunks.join(" ");
}

function commentVariantFocus(index) {
  if (index === 1) {
    return "Prioriza identificación clara de la canción o del lanzamiento, fecha, contexto del álbum o naturaleza de la publicación si está verificado.";
  }
  if (index === 2) {
    return "Prioriza contexto del artista, del álbum o de la grabación, evitando repetir literalmente lo ya dicho en el comentario 1.";
  }
  return "Prioriza detalles complementarios verificables de catalogación, recepción, clasificación, etiquetas, edición o contexto enciclopédico, sin repetir lo anterior.";
}

function buildPrompt(track, facts, commentIndex = 1, totalComments = 3) {
  const metadata = baseMetadataLine(track);
  const factLines = compactUniq(facts || [], MAX_FACTS)
    .map((x, i) => `${i + 1}. ${x}`)
    .join("\n");

  const seriesInstruction = totalComments > 1
    ? `\nSERIE DE COMENTARIOS:\nEste es el comentario ${commentIndex} de ${totalComments}. Debe tener un enfoque distinto respecto a los otros comentarios de la misma pista, sin repetir frases ni ideas de forma literal y sin salirte de los hechos verificados.\n${commentVariantFocus(commentIndex)}\n`
    : "";

  return [
    `METADATOS DISPONIBLES:\n${metadata || "Sin metadatos adicionales."}`,
    factLines ? `HECHOS VERIFICADOS:\n${factLines}` : "HECHOS VERIFICADOS:\nNo hay hechos externos suficientes; usa solo metadatos sin inventar.",
    `${seriesInstruction}\nINSTRUCCIONES DE REDACCIÓN:\n` +
      "- Escribe un único párrafo continuo, natural y completo.\n" +
      "- Usa español de España, tono objetivo y profesional.\n" +
      "- No inventes datos, no especules y no uses relleno literario.\n" +
      "- No cites las fuentes dentro del párrafo.\n" +
      "- No listes datos con viñetas.\n" +
      "- No repitas literalmente el título, artista o álbum más de lo necesario.\n" +
      "- Si hay pocos hechos, redacta igualmente un comentario digno, pero sin añadir nada no verificado."
  ].join("\n\n");
}

function fallbackCommentary(track, index = 1, providedFacts = null) {
  const title = normalizeSpaces(track.title);
  const artist = normalizeSpaces(track.artist);
  const album = normalizeSpaces(track.album);
  const bestFacts = prioritizeFacts(title, artist, album, providedFacts || [], 3);

  if (bestFacts.length) {
    const intro =
      index === 1
        ? `${title ? `"${title}"` : "Esta pista"}`
        : index === 2
          ? `En relación con ${title ? `"${title}"` : "la pieza"}`
          : `Como dato complementario sobre ${title ? `"${title}"` : "esta grabación"}`;

    return cleanCommentary(
      `${intro}${artist ? ` de ${artist}` : ""}${album ? `, incluida en ${album}` : ""}, cuenta con información verificable que la sitúa en el siguiente contexto: ${bestFacts.join(" ")}`
    );
  }

  const parts = [];
  if (title) parts.push(`"${title}"`);
  if (artist) parts.push(`de ${artist}`);
  if (album) parts.push(`pertenece al álbum ${album}`);

  if (!parts.length) {
    return "No he encontrado datos verificados suficientes para ampliar el comentario de esta pista sin inventar información.";
  }

  return cleanCommentary(
    `${parts.join(" ")}. No he encontrado por ahora suficientes datos verificables adicionales para ampliar el comentario sin especular, así que conviene ceñirse a estos metadatos básicos.`
  );
}function sendSseHeaders(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
}

function sendSse(res, eventName, payload) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function finalizeCommentary(text, track, index, facts = []) {
  let s = cleanCommentary(text || "");
  s = loroFixCommentaryArtifacts(s);
  s = loroScrubEnglishLeaks(s);

  if (looksBadCommentary(s)) {
    s = fallbackCommentary(track, index, facts);
  }

  return cleanCommentary(s);
}

function cleanCommentaries(items, track, facts = []) {
  const out = [];
  const seen = new Set();

  for (let i = 0; i < (items || []).length; i++) {
    const cleaned = finalizeCommentary(items[i], track, i + 1, facts);
    const k = normalizeLooseText(cleaned);
    if (!cleaned || seen.has(k)) continue;
    seen.add(k);
    out.push(cleaned);
  }

  while (out.length < 3) {
    out.push(fallbackCommentary(track, out.length + 1, facts));
  }

  return out.slice(0, 3);
}

async function generateCommentaryVariant(track, facts, index, opts) {
  opts = opts || {};
  const prompt = buildPrompt(track, facts, index, 3);

  if (!opts.stream) {
    const raw = await callOllama(prompt);
    return finalizeCommentary(raw, track, index, facts);
  }

  const response = await abortablePost(OLLAMA_URL, {
    timeoutMs: OLLAMA_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      system: SPANISH_SYSTEM_PROMPT,
      prompt,
      stream: true,
      keep_alive: OLLAMA_KEEP_ALIVE,
      options: OLLAMA_OPTIONS
    })
  });

  if (!response.ok) {
    let detail = "";
    try { detail = await response.text(); } catch {}
    throw new Error(`ollama stream http ${response.status}${detail ? " - " + detail.slice(0, 200) : ""}`);
  }

  if (!response.body || !response.body.getReader) {
    throw new Error("ollama stream no disponible");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  function consumeLine(line) {
    const cleanLine = String(line || "").trim();
    if (!cleanLine) return;

    let data = null;
    try { data = JSON.parse(cleanLine); } catch (_e) { return; }

    if (data && data.error) throw new Error(String(data.error));

    if (data && typeof data.response === "string" && data.response) {
      full += data.response;
      if (typeof opts.onChunk === "function") opts.onChunk(data.response, full);
    }
  }

  while (true) {
    const part = await reader.read();
    if (part.done) break;

    buffer += decoder.decode(part.value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";

    for (const line of lines) consumeLine(line);
  }

  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);

  return finalizeCommentary(full, track, index, facts);
}

async function generateThreeCommentaries(track, facts, { streamFirst = false, onChunk = null } = {}) {
  const items = [];

  for (let i = 1; i <= 3; i++) {
    try {
      items[i - 1] = await generateCommentaryVariant(track, facts, i, {
        stream: streamFirst && i === 1,
        onChunk: streamFirst && i === 1 ? onChunk : null
      });
    } catch (e) {
      console.error(`ollama comentario ${i} error:`, e && e.message ? e.message : e);
      items[i - 1] = fallbackCommentary(track, i, facts);
    }
  }

  return cleanCommentaries(items, track, facts);
}

/* -------------------- Orquestación de Generación -------------------- */

async function generateForTrack(track) {
  const { title, artist, album } = track;
  const key = aiKeyBase(title, artist, album);

  const cached = lruGet(aiCache, key);
  if (cached) {
    const commentaries = Array.isArray(cached.commentaries) && cached.commentaries.length
      ? cached.commentaries.slice(0, 3)
      : cleanCommentaries([cached.commentary || ""], track, cached.facts || []);

    return {
      ok: true,
      pending: false,
      commentary: commentaries[0] || cached.commentary || "",
      commentaries,
      cached: true,
      track,
      facts: cached.facts || [],
      sources: cached.sources || [],
      ollama_error: null,
      timing: cached.timing || null
    };
  }

  if (inflightRequests.has(key)) return inflightRequests.get(key);

  const promise = (async () => {
    const t0 = Date.now();
    const ctx = await getFacts({ title, artist, album, fast: false });
    const facts = ctx.facts || [];
    const sources = ctx.sources || [];

    const commentaries = await generateThreeCommentaries(track, facts, { streamFirst: false });
    const commentary = commentaries[0] || fallbackCommentary(track, 1, facts);

    const resObj = {
      ok: true,
      pending: false,
      commentary,
      commentaries,
      cached: false,
      track,
      facts,
      sources,
      ollama_error: null,
      timing: {
        facts_ms: null,
        first_chunk_ms: null,
        total_ms: Date.now() - t0
      }
    };

    lruSet(aiCache, key, resObj, AI_CACHE_MAX);
    return resObj;
  })();

  inflightRequests.set(key, promise);
  try {
    return await promise;
  } finally {
    inflightRequests.delete(key);
  }
}

async function streamForTrack(track, res) {
  const { title, artist, album } = track;
  const key = aiKeyBase(title, artist, album);

  sendSseHeaders(res);

  const cached = lruGet(aiCache, key);
  if (cached) {
    const commentaries = Array.isArray(cached.commentaries) && cached.commentaries.length
      ? cached.commentaries.slice(0, 3)
      : cleanCommentaries([cached.commentary || ""], track, cached.facts || []);
    const commentary = commentaries[0] || cached.commentary || "";

    sendSse(res, "start", { ok: true, cached: true, track, pending: false });
    sendSse(res, "chunk", { text: commentary, full: commentary });
    sendSse(res, "done", {
      ok: true,
      pending: false,
      commentary,
      commentaries,
      cached: true,
      track,
      facts: cached.facts || [],
      sources: cached.sources || [],
      ollama_error: null,
      timing: cached.timing || null
    });
    return res.end();
  }

  let facts = [];
  let sources = [];
  let commentaries = [];
  let ollamaError = null;
  let firstChunkAt = null;
  const t0 = Date.now();
  let tFacts = null;

  try {
    sendSse(res, "start", { ok: true, cached: false, pending: true, message: PENDING_MSG, track });

    const ctx = await getFacts({ title, artist, album, fast: true });
    facts = ctx.facts || [];
    sources = ctx.sources || [];
    tFacts = Date.now();

    sendSse(res, "facts", {
      ok: true,
      facts_count: facts.length,
      sources_count: sources.length,
      track,
      ttfacts_ms: tFacts - t0
    });

    commentaries = await generateThreeCommentaries(track, facts, {
      streamFirst: true,
      onChunk: (chunk, full) => {
        if (firstChunkAt === null) firstChunkAt = Date.now();
        sendSse(res, "chunk", { text: chunk, full });
      }
    });
  } catch (e) {
    ollamaError = e && e.message ? String(e.message) : "unknown ollama error";
    console.error("ollama stream error:", ollamaError);
    commentaries = cleanCommentaries([], track, facts);
  }

  const commentary = commentaries[0] || fallbackCommentary(track, 1, facts);

  const resObj = {
    ok: true,
    pending: false,
    commentary,
    commentaries,
    cached: false,
    track,
    facts,
    sources,
    ollama_error: ollamaError,
    timing: {
      facts_ms: tFacts ? (tFacts - t0) : null,
      first_chunk_ms: firstChunkAt ? (firstChunkAt - t0) : null,
      total_ms: Date.now() - t0
    }
  };

  lruSet(aiCache, key, resObj, AI_CACHE_MAX);

  sendSse(res, "done", resObj);
  return res.end();
}  
/* -------------------- Comentarios bajo demanda, uno a uno -------------------- */

function clampCommentIndex(value) {
  const n = parseInt(String(value || "1"), 10);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(3, n));
}

function oneCommentCacheKey(track, index) {
  return "one|" + clampCommentIndex(index) + "|" + aiKeyBase(
    track && track.title || "",
    track && track.artist || "",
    track && track.album || ""
  );
}

/* -------------------- LOROPI FAST FIRST CHUNK -------------------- */

const LORO_FAST_SYSTEM_PROMPT = [
  "Eres un comentarista musical factual para una interfaz Hi-Fi.",
  "Escribe en español de España.",
  "No inventes datos.",
  "Usa solo título, artista, álbum y hechos cacheados si existen.",
  "Devuelve un único párrafo limpio, sin encabezados."
].join(" ");

const LORO_FAST_OPTIONS = Object.assign({}, OLLAMA_OPTIONS, {
  num_ctx: intEnv("OLLAMA_FAST_NUM_CTX", 768, 64),
  num_predict: intEnv("OLLAMA_FAST_NUM_PREDICT", 150, 1),
  num_batch: intEnv("OLLAMA_FAST_NUM_BATCH", 128, 1),
  repeat_last_n: intEnv("OLLAMA_FAST_REPEAT_LAST_N", 96, 0)
});

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getCachedFactsForTrack(track) {
  if (!ENABLE_RAG) return { cached: false, facts: [], sources: [] };

  const k = factsKey(
    track && track.title || "",
    track && track.artist || "",
    track && track.album || ""
  );

  const cached = lruGet(factsCache, k);

  if (cached && Date.now() - cached.t < FACTS_TTL_MS) {
    return {
      cached: true,
      facts: cached.facts || [],
      sources: cached.sources || []
    };
  }

  return { cached: false, facts: [], sources: [] };
}

function warmFactsInBackground(track) {
  if (!ENABLE_RAG || !track) return;

  getFacts({
    title: track.title,
    artist: track.artist,
    album: track.album,
    fast: true
  }).catch(e => {
    console.error("facts warmup error:", e && e.message ? e.message : e);
  });
}

function buildInstantPrompt(track, facts, index) {
  const title = normalizeSpaces(track && track.title || "");
  const artist = normalizeSpaces(track && track.artist || "");
  const album = normalizeSpaces(track && track.album || "");

  const factList = Array.isArray(facts) && facts.length
    ? facts.slice(0, 2).map(f => "- " + f).join("\n")
    : "- No hay hechos adicionales cacheados todavía.";

  const focus = [
    "Identifica la pista, artista y álbum con naturalidad.",
    "Aporta contexto factual breve sin repetir literalmente el primer comentario.",
    "Usa otro ángulo verificable o reconoce la limitación de datos."
  ][((Number(index) || 1) - 1) % 3];

  return [
    "Escribe SOLO el comentario " + index + " de 3.",
    "Prioridad: empezar rápido y ser factual.",
    "No inventes productores, fechas, sesiones, premios ni anécdotas.",
    "Un único párrafo breve de 2 a 4 frases.",
    "No numeres, no uses encabezados, no menciones que eres una IA.",
    "Enfoque: " + focus,
    "",
    "DATOS:",
    "Título: " + (title || "Desconocido"),
    "Artista: " + (artist || "Desconocido"),
    "Álbum: " + (album || "Desconocido"),
    "",
    "HECHOS CACHEADOS:",
    factList,
    "",
    "Devuelve solo el comentario final en español."
  ].join("\n");
}

async function callOllamaFast(prompt) {
  const response = await abortablePost(OLLAMA_URL, {
    timeoutMs: OLLAMA_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      system: LORO_FAST_SYSTEM_PROMPT,
      prompt,
      stream: false,
      keep_alive: OLLAMA_KEEP_ALIVE,
      options: LORO_FAST_OPTIONS
    })
  });

  if (!response.ok) {
    let detail = "";
    try { detail = await response.text(); } catch {}
    throw new Error(`ollama fast http ${response.status}${detail ? " - " + detail.slice(0, 200) : ""}`);
  }

  const data = await response.json();
  const text = (data && typeof data.response === "string" && data.response.trim()) || "";
  return cleanCommentary(text);
}

async function callOllamaStreamingFast(prompt, onChunk) {
  const response = await abortablePost(OLLAMA_URL, {
    timeoutMs: OLLAMA_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      system: LORO_FAST_SYSTEM_PROMPT,
      prompt,
      stream: true,
      keep_alive: OLLAMA_KEEP_ALIVE,
      options: LORO_FAST_OPTIONS
    })
  });

  if (!response.ok) {
    let detail = "";
    try { detail = await response.text(); } catch {}
    throw new Error(`ollama fast stream http ${response.status}${detail ? " - " + detail.slice(0, 200) : ""}`);
  }

  if (!response.body || !response.body.getReader) {
    throw new Error("ollama fast stream no disponible");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";

  function consumeLine(line) {
    const cleanLine = String(line || "").trim();
    if (!cleanLine) return;

    let data = null;
    try { data = JSON.parse(cleanLine); } catch (_e) { return; }

    if (data && data.error) throw new Error(String(data.error));

    if (data && typeof data.response === "string" && data.response) {
      fullText += data.response;
      if (typeof onChunk === "function") onChunk(data.response, fullText);
    }
  }

  while (true) {
    const part = await reader.read();
    if (part.done) break;

    buffer += decoder.decode(part.value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";

    for (const line of lines) consumeLine(line);
  }

  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);

  return cleanCommentary(fullText);
}

async function generateInstantCommentaryVariant(track, facts, index, opts) {
  opts = opts || {};
  const prompt = buildInstantPrompt(track, facts, index);

  const raw = opts.stream
    ? await callOllamaStreamingFast(prompt, opts.onChunk || null)
    : await callOllamaFast(prompt);

  return finalizeCommentary(raw, track, index, facts);
}

async function streamCachedCommentaryText(res, text, index) {
  const parts = String(text || "").match(/\S+\s*/g) || [String(text || "")];
  let full = "";

  for (const part of parts) {
    if (res.writableEnded) break;

    full += part;

    sendSse(res, "chunk", {
      text: part,
      full,
      comment_index: index,
      total_comments: 3,
      cached_stream: true
    });

    await sleepMs(18);
  }

  return full;
}

/* -------------------- FIN LOROPI FAST FIRST CHUNK -------------------- */

async function generateOneCommentaryForTrack(track, index) {
  index = clampCommentIndex(index);

  const key = oneCommentCacheKey(track, index);
  const cached = lruGet(aiCache, key);

  if (cached) {
    return {
      ok: true,
      pending: false,
      commentary: cached.commentary || "",
      commentaries: [cached.commentary || ""],
      comment_index: index,
      total_comments: 3,
      cached: true,
      track,
      facts: cached.facts || [],
      sources: cached.sources || [],
      ollama_error: null,
      timing: cached.timing || null
    };
  }

  const t0 = Date.now();

  const cachedFacts = getCachedFactsForTrack(track);
  warmFactsInBackground(track);

  const facts = cachedFacts.facts || [];
  const sources = cachedFacts.sources || [];

  let commentary = "";
  let ollamaError = null;

  try {
    commentary = await generateInstantCommentaryVariant(track, facts, index, {
      stream: false,
      onChunk: null
    });
  } catch (e) {
    ollamaError = e && e.message ? String(e.message) : "unknown ollama fast error";
    commentary = fallbackCommentary(track, index, facts);
  }

  commentary = finalizeCommentary(commentary, track, index, facts);

  const durationMs = Date.now() - t0;
  console.log(`[Llama Proxy] Generated fast commentary (index ${index}) in ${durationMs}ms`);

  const result = {
    ok: true,
    pending: false,
    commentary,
    commentaries: [commentary],
    comment_index: index,
    total_comments: 3,
    cached: false,
    fast_mode: true,
    facts_cached: cachedFacts.cached,
    track,
    facts,
    sources,
    ollama_error: ollamaError,
    timing: {
      facts_ms: 0,
      first_chunk_ms: null,
      total_ms: Date.now() - t0
    }
  };

  lruSet(aiCache, key, result, AI_CACHE_MAX);
  return result;
}async function streamOneCommentaryForTrack(track, index, res) {
  index = clampCommentIndex(index);

  sendSseHeaders(res);

  const key = oneCommentCacheKey(track, index);
  const cached = lruGet(aiCache, key);

  const t0 = Date.now();
  let firstChunkAt = null;

  if (cached && cached.commentary) {
    sendSse(res, "start", {
      ok: true,
      cached: true,
      pending: false,
      fast_mode: true,
      track,
      comment_index: index,
      total_comments: 3
    });

    firstChunkAt = Date.now();
    await streamCachedCommentaryText(res, cached.commentary, index);

    sendSse(res, "done", {
      ok: true,
      pending: false,
      commentary: cached.commentary,
      commentaries: [cached.commentary],
      comment_index: index,
      total_comments: 3,
      cached: true,
      fast_mode: true,
      track,
      facts: cached.facts || [],
      sources: cached.sources || [],
      ollama_error: null,
      timing: {
        facts_ms: 0,
        first_chunk_ms: firstChunkAt - t0,
        total_ms: Date.now() - t0
      }
    });

    return res.end();
  }

  let facts = [];
  let sources = [];
  let commentary = "";
  let ollamaError = null;

  try {
    sendSse(res, "start", {
      ok: true,
      cached: false,
      pending: true,
      fast_mode: true,
      message: "Redactando comentario con metadatos básicos...",
      track,
      comment_index: index,
      total_comments: 3
    });

    const cachedFacts = getCachedFactsForTrack(track);
    facts = cachedFacts.facts || [];
    sources = cachedFacts.sources || [];

    sendSse(res, "facts", {
      ok: true,
      fast_mode: true,
      facts_cached: cachedFacts.cached,
      facts_count: facts.length,
      sources_count: sources.length,
      track,
      comment_index: index,
      total_comments: 3,
      ttfacts_ms: 0
    });

    warmFactsInBackground(track);

    commentary = await generateInstantCommentaryVariant(track, facts, index, {
      stream: true,
      onChunk: function (chunk, full) {
        if (firstChunkAt === null) firstChunkAt = Date.now();

        sendSse(res, "chunk", {
          text: chunk,
          full: full,
          comment_index: index,
          total_comments: 3
        });
      }
    });

    commentary = finalizeCommentary(commentary, track, index, facts);
  } catch (e) {
    ollamaError = e && e.message ? String(e.message) : "unknown ollama fast stream error";
    console.error("ollama fast one-comment stream error:", ollamaError);

    commentary = fallbackCommentary(track, index, facts);

    if (firstChunkAt === null) firstChunkAt = Date.now();

    sendSse(res, "chunk", {
      text: commentary,
      full: commentary,
      comment_index: index,
      total_comments: 3
    });
  }

  const result = {
    ok: true,
    pending: false,
    commentary,
    commentaries: [commentary],
    comment_index: index,
    total_comments: 3,
    cached: false,
    fast_mode: true,
    track,
    facts,
    sources,
    ollama_error: ollamaError,
    timing: {
      facts_ms: 0,
      first_chunk_ms: firstChunkAt ? (firstChunkAt - t0) : null,
      total_ms: Date.now() - t0
    }
  };

  lruSet(aiCache, key, result, AI_CACHE_MAX);

  sendSse(res, "done", result);
  return res.end();
}

/* -------------------- Servidor HTTP principal -------------------- */

async function createServerHandler(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      service: "llama_commentary_proxy",
      model: OLLAMA_MODEL,
      keep_alive: OLLAMA_KEEP_ALIVE
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 404, { ok: false, error: "not_found" });
  }

  const body = await readJsonBody(req).catch(() => ({}));
  const track = {
    title: normalizeSpaces(body.title || ""),
    artist: normalizeSpaces(body.artist || ""),
    album: normalizeSpaces(body.album || "")
  };

  if (!track.title && !track.artist && !track.album) {
    return sendJson(res, 400, {
      ok: false,
      error: "missing_track_metadata"
    });
  }

  const singleComment =
    body.single_comment === true ||
    body.single_comment === 1 ||
    body.single_comment === "1" ||
    body.comment_index !== undefined ||
    body.index !== undefined;

  const commentIndex = clampCommentIndex(
    body.comment_index !== undefined ? body.comment_index : body.index
  );

  console.log(`[Llama Proxy] Received request: ${req.url} | Track: "${track.title}" by "${track.artist}" | index: ${commentIndex}`);

  try {
    if (req.url === "/api/llama/commentary") {
      if (singleComment) {
        const result = await generateOneCommentaryForTrack(track, commentIndex);
        return sendJson(res, 200, result);
      }

      const result = await generateForTrack(track);
      return sendJson(res, 200, result);
    }

    if (req.url === "/api/llama/commentary/stream") {
      if (singleComment) {
        await streamOneCommentaryForTrack(track, commentIndex, res);
        return;
      }

      await streamForTrack(track, res);
      return;
    }

    if (req.url === "/api/llama/commentary/one") {
      const result = await generateOneCommentaryForTrack(track, commentIndex);
      return sendJson(res, 200, result);
    }

    if (req.url === "/api/llama/commentary/one/stream") {
      await streamOneCommentaryForTrack(track, commentIndex, res);
      return;
    }

    return sendJson(res, 404, { ok: false, error: "not_found" });
  } catch (err) {
    const message = err && err.message ? String(err.message) : "internal_error";

    if (req.url && req.url.indexOf("/stream") !== -1) {
      sendSseHeaders(res);
      sendSse(res, "done", {
        ok: false,
        pending: false,
        error: message,
        commentary: "",
        commentaries: [],
        comment_index: singleComment ? commentIndex : 1,
        total_comments: singleComment ? 3 : 0,
        track
      });
      return res.end();
    }

    return sendJson(res, 500, {
      ok: false,
      error: message,
      commentary: "",
      commentaries: [],
      comment_index: singleComment ? commentIndex : 1,
      total_comments: singleComment ? 3 : 0,
      track
    });
  }
}

const server = http.createServer((req, res) => {
  Promise.resolve(createServerHandler(req, res)).catch(err => {
    const message = err && err.message ? String(err.message) : "internal_error";
    try {
      sendJson(res, 500, { ok: false, error: message });
    } catch {
      try { res.end(); } catch {}
    }
  });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.log(`[llama-commentary-proxy] Port ${PORT} is in use. Attempting to free it...`);
    try {
      const myPid = process.pid;
      const { execSync } = require("child_process");
      const stdout = execSync(`fuser ${PORT}/tcp 2>/dev/null || true`).toString();
      const pids = stdout.match(/\d+/g) || [];
      const otherPids = pids.map(Number).filter(pid => pid && pid !== myPid);

      if (otherPids.length > 0) {
        console.log(`[llama-commentary-proxy] Killing other processes on port ${PORT}: ${otherPids.join(", ")}`);
        otherPids.forEach(pid => {
          try {
            process.kill(pid, "SIGKILL");
          } catch (kp) {}
        });
      } else {
        console.log(`[llama-commentary-proxy] No other PIDs found via parsing. Falling back to fuser -k...`);
        execSync(`fuser -k ${PORT}/tcp`, { stdio: "ignore" });
      }

      console.log(`[llama-commentary-proxy] Sent kill signal. Waiting 1000ms before retrying...`);
      setTimeout(() => {
        try {
          server.listen(PORT, "127.0.0.1");
        } catch (e) {}
      }, 1000);
    } catch (e) {
      console.error(`[llama-commentary-proxy] Could not kill process on port ${PORT}.`);
      process.exit(1);
    }
  } else {
    throw err;
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[llama-commentary-proxy] listening on http://127.0.0.1:${PORT}`);
  console.log(`[llama-commentary-proxy] model=${OLLAMA_MODEL} keep_alive=${OLLAMA_KEEP_ALIVE}`);
});
