// public/llama-commentary.js

// ... (rest of the file remains unchanged)

function finalizeCommentary(text, track) {
  let s = cleanCommentary(text || "");
  s = loroFixCommentaryArtifacts(s);
  s = loroScrubEnglishLeaks(s);

  if (looksBadCommentary(s)) {
    s = fallbackCommentary(track, 1, []);
  }

  return cleanCommentary(s);
}

// ... (rest of the file remains unchanged)
