// Eliminar lógica de transición y autoscroll horizontal
function cancelCommentTicker(resetPosition) {
  commentTickerToken += 1;

  if (commentTickerRaf) {
    try { cancelAnimationFrame(commentTickerRaf); } catch (_e) {}
  }

  if (commentTickerTimer) {
    try { clearTimeout(commentTickerTimer); } catch (_e) {}
  }

  commentTickerRaf = 0;
  commentTickerTimer = null;

  if (resetPosition && bodyEl) {
    try {
      bodyEl.style.scrollBehavior = "auto";
      bodyEl.scrollLeft = 0;
    } catch (_e) {}
  }
}

function startCommentTicker() {
  cancelCommentTicker(true);
  if (!bodyEl || collapsed) return;

  const txt = clean(bodyEl.textContent || "");
  if (!txt) return;

  const token = ++commentTickerToken;

  requestAnimationFrame(function () {
    requestAnimationFrame(function () {
      if (token !== commentTickerToken || !bodyEl || collapsed) return;
      scheduleCommentTickerPass(token, COMMENT_TICKER_START_DELAY_MS);
    });
  });
}

function startCommentTickerSoon(token) {
  requestAnimationFrame(function () {
    requestAnimationFrame(function () {
      if (variantsOpen) return; // do not start ticker when modal open
      if (token && typeof commentBoxToken !== "undefined" && token !== commentBoxToken) return;
      startCommentTicker();
    });
  });
}

// Eliminar lógica de transición SOLO de la caja de comentarios
function cancelCommentBoxTransition() {
  cancelCommentTicker(true);
  if (commentBoxTimer) clearTimeout(commentBoxTimer);
  commentBoxTimer = null;

  if (commentBoxRaf) cancelAnimationFrame(commentBoxRaf);
  commentBoxRaf = 0;

  commentBoxReady = true;
  commentBoxPendingText = "";
  commentBoxPendingToken = 0;
}

function setCommentBoxBaseVisual() {
  ensurePanel();
  if (!bodyEl) return;

  // Solo la caja de comentarios. No toca metaEl, bottomEl, topEl ni la caja de canción.
  bodyEl.style.opacity = "1";
  bodyEl.style.transform = "translateY(0) scale(1)";
  bodyEl.style.filter = "blur(0)";
}

function paintCommentBoxText(text, token) {
  ensurePanel();
  if (!bodyEl) return;
  if (token && token !== commentBoxToken) return;

  bodyEl.textContent = text || "";
  startCommentTickerSoon();
  bodyEl.style.transition = "opacity .22s ease, transform .22s ease, filter .22s ease";
  bodyEl.style.opacity = "1";
  bodyEl.style.transform = "translateY(0) scale(1)";
  bodyEl.style.filter = "blur(0)";

  try { bodyEl.scrollTop = bodyEl.scrollHeight; } catch (_e) {}
}

function flushCommentBoxText(token) {
  if (!commentBoxReady) return;
  if (commentBoxPendingToken !== token) return;
  if (commentBoxRaf) return;

  // Prepare a promise that resolves when the paint actually happens
  commentBoxPaintPromise = new Promise(function (res) {
    commentBoxPaintResolve = res;
  });

  commentBoxRaf = requestAnimationFrame(function () {
    commentBoxRaf = 0;

    if (commentBoxPendingToken !== token) {
      // If token changed, resolve immediately to avoid hanging awaits
      if (commentBoxPaintResolve) {
        commentBoxPaintResolve();
        commentBoxPaintResolve = null;
        commentBoxPaintPromise = null;
      }
      return;
    }

    paintCommentBoxText(commentBoxPendingText, token);

    if (commentBoxPaintResolve) {
      commentBoxPaintResolve();
      commentBoxPaintResolve = null;
      commentBoxPaintPromise = null;
    }
  });
}

function beginCommentBoxTransitionOnFirstChunk(index) {
  ensurePanel();

  cancelCommentBoxTransition();

  const token = ++commentBoxToken;
  commentBoxPendingToken = token;
  commentBoxPendingText = "";

  if (!bodyEl) {
    commentBoxReady = true;
    return token;
  }

  const previousText = clean(bodyEl.textContent || "");
  const hasPrevious = previousText.length > 0;

  // Comentario 1 o caja vacía: no hay transición de salida.
  if (index <= 1 || !hasPrevious) {
    commentBoxReady = true;
    bodyEl.textContent = "";
    bodyEl.style.transition = "none";
    bodyEl.style.opacity = "1";
    bodyEl.style.transform = "translateY(0) scale(1)";
    bodyEl.style.filter = "blur(0)";
    return token;
  }

  // Comentarios 2/3 y 3/3:
  // la caja de canción/artista/álbum permanece intacta.
  // Solo el texto/caja de comentario se desvanece.
  commentBoxReady = false;

  bodyEl.style.transition = "none";
  bodyEl.style.opacity = "1";
  bodyEl.style.transform = "translateY(0) scale(1)";
  bodyEl.style.filter = "blur(0)";

  // Forzar reflow para que la transición sea visible.
  void bodyEl.offsetHeight;

  bodyEl.style.transition = "opacity .55s ease, transform .55s ease, filter .55s ease";
  bodyEl.style.opacity = "0";
  bodyEl.style.transform = "translateY(-8px) scale(.992)";
  bodyEl.style.filter = "blur(4px)";

  commentBoxTimer = setTimeout(function () {
    if (token !== commentBoxToken || !bodyEl) return;

    commentBoxTimer = null;

    bodyEl.textContent = "";
    bodyEl.style.transition = "none";
    bodyEl.style.opacity = "0";
    bodyEl.style.transform = "translateY(8px) scale(.992)";
    bodyEl.style.filter = "blur(3px)";

    try { bodyEl.scrollTop = 0; } catch (_e) {}

    commentBoxReady = true;
    flushCommentBoxText(token);
  }, 560);

  return token;
}

function queueCommentBoxStreamText(text, token) {
  if (!token) token = commentBoxToken;

  commentBoxPendingToken = token;
  commentBoxPendingText = text || "";

  if (!commentBoxReady) return;

  flushCommentBoxText(token);
}

// Eliminar lógica de transición SOLO de la caja de comentarios
function finishCommentBoxStreamText(text, token) {
  if (!token) token = commentBoxToken;

  commentBoxPendingToken = token;
  commentBoxPendingText = text || "";
  commentBoxReady = true;

  flushCommentBoxText(token);

  // Return a promise that resolves once the comment box has been painted.
  if (commentBoxPaintPromise) return commentBoxPaintPromise;
  return Promise.resolve();
}

// Mantener la lógica de mostrar un solo comentario a la vez y esperar su lectura antes de pasar al siguiente
async function getOneComment(track, index, controller, seq) {
  let streamedText = "";
  let finalData = null;
  let visualToken = 0;
  let firstChunkAt = 0;

  try {
    finalData = await fetchOneCommentaryStream(track, index, {
      onStart: function () {
        if (seq !== requestSeq) return;

        // No se borra nada aquí.
        // El comentario anterior permanece visible hasta que llega el primer chunk real.
        setStatus(index === 1 ? "Redactando 1/3" : "Esperando IA · " + index + "/3");
      },
      onFacts: function () {
        if (seq !== requestSeq) return;

        // La caja de artista/canción/álbum sigue intacta.
        setStatus(index === 1 ? "Redactando 1/3" : "Esperando IA · " + index + "/3");
      },
      onChunk: function (_chunk, full) {
        if (seq !== requestSeq) return;

        // Aquí empieza realmente a contar el tiempo de lectura.
        if (!firstChunkAt) {
          firstChunkAt = Date.now();
        }

        // Recibimos el texto completo en memoria, pero NO lo pintamos por trozos.
        // Así cada comentario aparece completo cuando la IA termina de generarlo.
        streamedText = full || streamedText || "";
        setStatus("Redactando " + index + "/3");

        lastCommentary = commentaryCopyText(
          generatedComments.concat([streamedText]).filter(Boolean)
        );

        updateButtons();
      },
      onDone: function () {}
    }, controller ? controller.signal : null);
  } catch (err) {
    if (err && err.name === "AbortError") throw err;

    finalData = await fetchOneCommentary(track, index, controller ? controller.signal : null);

    if (!firstChunkAt) {
      firstChunkAt = Date.now();
    }

    if (!visualToken) {
      visualToken = beginCommentBoxTransitionOnFirstChunk(index);
    }
  }

  const finalText = clean((finalData && finalData.commentary) || streamedText || "");

  if (!visualToken) {
    visualToken = beginCommentBoxTransitionOnFirstChunk(index);
  }

  return {
    text: finalText || "Comentario no disponible para esta pista.",
    data: finalData || {},
    visualToken: visualToken,
    firstChunkAt: firstChunkAt || Date.now()
  };
}

async function requestCommentary(track, force) {
  track = track || {};

  if (currentTrack && sameTrack(track, currentTrack)) {
    track = mergeTrack(currentTrack, track);
  } else {
    track = {
      zoneId: track.zoneId || "",
      zoneName: clean(track.zoneName || ""),
      title: clean(track.title || ""),
      artist: clean(track.artist || ""),
      album: clean(track.album || "")
    };
  }

  const key = trackKey(track);

  if (!track.title && !track.artist && !track.album) return;

  if (loading) {
    if (currentTrack && sameTrack(track, currentTrack)) {
      currentTrack = mergeTrack(currentTrack, track);
      return;
    }

    pendingTrack = track;
    requestSeq += 1;
    clearActiveRequest();
    loading = false;

    cancelCommentBoxTransition();
    setMeta(track);
    setBadge(false);
    setText("");
    setStatus("Cambiando pista…");
    updateButtons();

    setTimeout(function () {
      if (!pendingTrack) return;

      const next = pendingTrack;
      pendingTrack = null;
      requestCommentary(next, true);
    }, 0);

    return;
  }

  if (!force && currentTrack && sameTrack(track, currentTrack) && currentKey === key) {
    currentTrack = mergeTrack(currentTrack, track);
    return;
  }

  clearLoop();
  clearActiveRequest();
  cancelCommentBoxTransition();

  currentTrack = track;
  currentKey = key;
  lockedZoneId = track.zoneId || "";
  pendingDifferentKey = "";
  pendingDifferentCount = 0;

  loading = true;
  pendingTrack = null;
  generatedComments = [];
  lastCommentary = "";

  const seq = ++requestSeq;
  const controller = window.AbortController ? new AbortController() : null;
  activeController = controller;

  setMeta(track);
  setBadge(false);
  setText("");
  setStatus("Redactando 1/3");
  updateButtons();

  try {
    setStatus("Redactando 1/3");

    const one = await getOneComment(track, 1, controller, seq);

    if (seq !== requestSeq) return;

    await finishCommentBoxStreamText(one.text, one.visualToken);
    generatedComments[0] = one.text;

    lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
    setStatus("Leyendo 1/3");
    updateButtons();
    try { updateVariantIndicators(); } catch (_e) {}

    await waitReadable(
      estimateReadTimeMs(generatedComments[0]),
      controller ? controller.signal : null
    );

    if (seq !== requestSeq) return;

    setStatus("Redactando 2/3");

    const two = await getOneComment(track, 2, controller, seq);

    if (seq !== requestSeq) return;

    await finishCommentBoxStreamText(two.text, two.visualToken);
    generatedComments[1] = two.text;

    lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
    setStatus("Leyendo 2/3");
    updateButtons();
    try { updateVariantIndicators(); } catch (_e) {}

    await waitReadable(
      estimateReadTimeMs(generatedComments[1]),
      controller ? controller.signal : null
    );

    if (seq !== requestSeq) return;

    setStatus("Redactando 3/3");

    const three = await getOneComment(track, 3, controller, seq);

    if (seq !== requestSeq) return;

    await finishCommentBoxStreamText(three.text, three.visualToken);
    generatedComments[2] = three.text;

    lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
    setStatus("Listo · 3/3");
    updateButtons();
    try { updateVariantIndicators(); } catch (_e) {}

    loading = false;
    activeController = null;

    await waitReadable(
      estimateReadTimeMs(generatedComments[2]),
      controller ? controller.signal : null
    );

    if (seq !== requestSeq) return;

    try { startCommentTickerSoon(three.visualToken); } catch (_e) {}

    startLoop(2);
  } catch (err) {
    if (err && err.name === "AbortError") return;

    if (seq === requestSeq) {
      setStatus("Sin respuesta");
      setText("Comentario no disponible en este momento. Pulsa ↻ para reintentar.");
    }

    loading = false;
    activeController = null;
    updateButtons();
  } finally {
    if (activeController === controller) activeController = null;

    loading = false;
    updateButtons();

    if (pendingTrack) {
      const next = pendingTrack;
      pendingTrack = null;

      if (!sameTrack(next, track)) {
        setTimeout(function () {
          requestCommentary(next, true);
        }, 0);
      }
    }
  }
}
