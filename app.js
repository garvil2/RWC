// app.js

// ... (rest of the file remains unchanged)

async function generateCommentaryForTrack(track) {
  const { title, artist, album } = track;
  const key = aiKeyBase(title, artist, album);

  const cached = lruGet(aiCache, key);
  if (cached) {
    return {
      ok: true,
      pending: false,
      commentary: cached.commentary || "",
      commentaries: [cached.commentary || ""],
      track,
      facts: cached.facts || [],
      sources: cached.sources || [],
      ollama_error: null,
      timing: cached.timing || null
    };
  }

  const t0 = Date.now();
  const ctx = await getFacts({ title, artist, album });
  const facts = ctx.facts || [];
  const sources = ctx.sources || [];

  const commentaries = await generateThreeCommentaries(track, facts);
  const commentary = commentaries[0] || fallbackCommentary(track, 1, facts);

  const result = {
    ok: true,
    pending: false,
    commentary,
    commentaries,
    track,
    facts,
    sources,
    ollama_error: null,
    timing: {
      total_ms: Date.now() - t0
    }
  };

  lruSet(aiCache, key, result, AI_CACHE_MAX);
  return result;
}

// ... (rest of the file remains unchanged)
