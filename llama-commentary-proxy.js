// llama-commentary-proxy.js

// ... (rest of the file remains unchanged)

async function generateCommentaryVariant(track, facts, index) {
  const prompt = buildPrompt(track, facts, index);

  const raw = await callOllama(prompt);
  return finalizeCommentary(raw, track, index, facts);
}

// ... (rest of the file remains unchanged)
