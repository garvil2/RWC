// llama-commentary.js – Panel de comentarios IA para Roon Web Controller
// Versión limpia: comentarios bajo demanda 1/3 -> 2/3 -> 3/3 y bucle posterior.
(function () {
  "use strict";
try {
    if (window.__llamaCommentaryDestroy && typeof window.__llamaCommentaryDestroy === "function") {
      window.__llamaCommentaryDestroy();
    }
  } catch (_e) {}

  const ROOT_ATTR = "data-llama-commentary-root";
  const TICKER_ROOT_ATTR = "data-llama-commentary-ticker-root";
  const UI_ATTR = "data-llama-commentary-ui";
  const PANEL_ID = "llama-commentary-panel";

  const PANEL_Z = "19";
  const MENU_Z = "1300";
  const READ_MS = 30000;

  // LOROPI: autoscroll horizontal tipo rótulo de noticias.
  const COMMENT_TICKER_START_DELAY_MS = 250;
  const COMMENT_TICKER_RESTART_PAUSE_MS = 650;
  const COMMENT_TICKER_MIN_OVERFLOW_PX = 10;

  // Tiempo de lectura contado desde que el comentario empieza a aparecer,
  // no desde que termina de escribirse.
  const COMMENT_VISIBLE_FROM_FIRST_CHUNK_MS = 22000;
  const COMMENT_MIN_AFTER_FINISH_MS = 2800;
  const COMMENT_MAX_AFTER_FINISH_MS = 9500;
  const EMPTY_GRACE_POLLS = 4;

  const PENDING_TEXT = "Analizando la pista…";
  // Marcadores de versión eliminados (no se usaban en el código)

  let destroyFns = [];
  let socket = null;
  let posTimer = null;
  let positionRaf = 0;

  let panel = null;
  let shellEl = null;
  let topEl = null;
  let bottomEl = null;
  let titleEl = null;
  let zoneEl = null;
  let statusEl = null;
  let metaEl = null;
  let bodyEl = null;
  let tickerBarEl = null;
  let tickerLabelEl = null;
  let badgeEl = null;
  let refreshBtn = null;
  let copyBtn = null;
  let collapseBtn = null;
  let variantsBtn = null;
  let speedMinusBtn = null;
  let speedPlusBtn = null;
  let variantsModal = null;
  let variantsOpen = false;
  let variantsIndex = 0;
  let variantsIndicators = null;

  let currentTrack = null;
  let currentKey = "";
  let loading = false;
  let pendingTrack = null;
  let activeController = null;
  let requestSeq = 0;
  let emptyPolls = 0;
  let lockedZoneId = "";
  let pendingDifferentKey = "";
  let pendingDifferentCount = 0;
  const NEW_TRACK_CONFIRM_POLLS = 2;

  let generatedComments = [];
  let loopTimer = null;
  let loopIndex = 0;
  let lastCommentary = "";

  // LOROPI FIX:
  // La banda inferior no debe quedar oculta por un estado antiguo guardado.
  // Si localStorage tenía llamaCommentaryCollapsed=1, el rótulo desaparecía
  // y ya no había botón visible para recuperarlo.
  let collapsed = false;
  try {
    localStorage.removeItem("llamaCommentaryCollapsed");
    localStorage.setItem("llamaCommentaryCollapsed", "0");
  } catch (_e) {}

  let userSpeedPxS = 40;
  try {
    const s = localStorage.getItem("loropi_ticker_speed");
    if (s) {
      const v = parseInt(s, 10);
      if (!isNaN(v) && v >= 20 && v <= 120) {
        userSpeedPxS = v;
      }
    }
  } catch (_e) {}

  function saveSpeed(v) {
    userSpeedPxS = Math.max(20, Math.min(120, v));
    try {
      localStorage.setItem("loropi_ticker_speed", String(userSpeedPxS));
    } catch (_e) {}
    // trigger immediate speed change if ticker is running
    if (commentTickerTimer || commentTickerRaf) {
      startCommentTickerSoon();
    }
    // Si queremos que el cambio de velocidad afecte al tiempo de permanencia actual:
    try { clearLoop(); } catch (_e) {}
    try { if (generatedComments && generatedComments.length) startLoop(loopIndex); } catch (_e) {}
  }

  function clean(v) {
    return String(v || "").replace(/\s+/g, " ").trim();
  }

  function norm(v) {
    return clean(v).toLowerCase();
  }

  function escapeHtml(v) {
    return String(v || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isMobile() {
    return window.innerWidth <= 900 || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
  }

  function trackKey(track) {
    if (!track) return "";
    return [norm(track.title), norm(track.artist), norm(track.album)].join("|");
  }

  function sameTrack(a, b) {
    if (!a || !b) return false;

    const at = norm(a.title);
    const bt = norm(b.title);
    if (!at || !bt || at !== bt) return false;

    const aa = norm(a.artist);
    const ba = norm(b.artist);
    const al = norm(a.album);
    const bl = norm(b.album);

    if (aa && ba && aa === ba) return true;
    if (al && bl && al === bl) return true;

    // Tolerancia ante estados parciales de Roon.
    return (!aa || !ba) && (!al || !bl);
  }

  function mergeTrack(oldTrack, newTrack) {
    if (!oldTrack) return newTrack || null;
    if (!newTrack) return oldTrack;

    return {
      zoneId: newTrack.zoneId || oldTrack.zoneId || "",
      zoneName: clean(newTrack.zoneName || "") || clean(oldTrack.zoneName || ""),
      title: clean(newTrack.title || "") || clean(oldTrack.title || ""),
      artist: clean(newTrack.artist || "") || clean(oldTrack.artist || ""),
      album: clean(newTrack.album || "") || clean(oldTrack.album || "")
    };
  }

  function on(target, event, handler, options) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(event, handler, options);
    destroyFns.push(function () {
      try { target.removeEventListener(event, handler, options); } catch (_e) {}
    });
  }

  function safeInsertBefore(parent, node, ref) {
    if (!parent) return;
    try {
      if (!node) return;
      if (node.parentNode && node.parentNode !== parent) {
        try { node.parentNode.removeChild(node); } catch (_e) {}
      }
      if (ref && ref.parentNode !== parent) ref = null;
      parent.insertBefore(node, ref || null);
    } catch (_e) {
      try {
        if (node && node.parentNode !== parent) {
          try { node.parentNode.removeChild(node); } catch (_e2) {}
        }
        parent.appendChild(node);
      } catch (__e) {}
    }
  }

  function clearLoop() {
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
    loopIndex = 0;
    try { cancelCommentTicker(true); } catch (_e) {}
  }

  function clearActiveRequest() {
    if (activeController) {
      try { activeController.abort(); } catch (_e) {}
    }
    activeController = null;
  }

  function commentaryCopyText(items) {
    if (!items || !items.length) return "";
    if (items.length === 1) return items[0] || "";
    return items.map(function (txt, idx) {
      return "Comentario " + (idx + 1) + ": " + (txt || "");
    }).join("\n\n");
  }

  function setStatus(text) {
    ensurePanel();
    if (statusEl) statusEl.textContent = text || "";
  }

  function setText(text) {
    ensurePanel();
    if (!bodyEl) return;

    cancelCommentBoxTransition();

    bodyEl.style.transition = "opacity .12s ease, transform .12s ease, filter .12s ease";
    bodyEl.style.opacity = "1";
    bodyEl.style.transform = "translateY(0) scale(1)";
    bodyEl.style.filter = "blur(0)";
    bodyEl.textContent = text || "";
    startCommentTickerSoon();
  }

  function swapText(text) {
    ensurePanel();
    if (!bodyEl) return;

    bodyEl.style.opacity = "0";
    bodyEl.style.transform = "translateY(6px)";
    bodyEl.style.filter = "blur(2px)";

    setTimeout(function () {
      if (!bodyEl) return;
      bodyEl.textContent = text || "";
    startCommentTickerSoon();
      bodyEl.style.opacity = "1";
      bodyEl.style.transform = "translateY(0)";
      bodyEl.style.filter = "blur(0)";
    }, 80);
  }

  function setBadge(cached) {
    ensurePanel();
    if (!badgeEl) return;

    if (!cached) {
      badgeEl.style.display = "none";
      badgeEl.innerHTML = "";
      return;
    }

    badgeEl.style.display = "block";
    badgeEl.innerHTML =
      '<span style="display:inline-block;font-size:11px;padding:5px 9px;border-radius:999px;background:rgba(96,165,250,.16);color:#dbeafe;border:1px solid rgba(96,165,250,.18);">desde caché</span>';
  }

  function setMeta(track) {
    ensurePanel();

    if (!track) {
      if (zoneEl) zoneEl.textContent = "Zona: automática";
      if (metaEl) metaEl.innerHTML = "";
      return;
    }

    if (zoneEl) {
      zoneEl.textContent = track.zoneName ? ("Zona: " + track.zoneName) : "Zona: automática";
    }

    if (metaEl) {
      metaEl.innerHTML =
        '<div style="font-weight:700;font-size:14px;margin-bottom:4px;">' + escapeHtml(track.title || "Sin pista") + '</div>' +
        '<div style="opacity:.94;">' + escapeHtml(track.artist || "Sin artista") + '</div>' +
        '<div style="opacity:.74;margin-top:2px;">' + escapeHtml(track.album || "Sin álbum") + '</div>';
    }
  }

  function updateButtons() {
    if (refreshBtn) {
      refreshBtn.disabled = !currentTrack || loading;
      refreshBtn.style.opacity = refreshBtn.disabled ? "0.45" : "1";
    }

    if (copyBtn) {
      copyBtn.disabled = !lastCommentary;
      copyBtn.style.opacity = copyBtn.disabled ? "0.45" : "1";
    }
  }

  function createButton(label, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute(UI_ATTR, "1");
    btn.style.width = "34px";
    btn.style.height = "34px";
    btn.style.minWidth = "34px";
    btn.style.border = "1px solid rgba(255,255,255,0.12)";
    btn.style.borderRadius = "12px";
    btn.style.background = "rgba(255,255,255,0.10)";
    btn.style.color = "#fff";
    btn.style.cursor = "pointer";
    btn.style.display = "inline-flex";
    btn.style.alignItems = "center";
    btn.style.justifyContent = "center";
    btn.style.fontSize = "15px";
    btn.style.lineHeight = "1";
    btn.style.padding = "0";
    btn.style.pointerEvents = "auto";
    btn.style.touchAction = "manipulation";
    btn.style.userSelect = "none";
    return btn;
  }

  function bindPress(btn, fn) {
    if (!btn) return;

    on(btn, "click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      fn();
    }, { passive: false });

    on(btn, "keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ev.stopPropagation();
        fn();
      }
    });
  }

  function removeOldPanel() {
    document.querySelectorAll("#" + PANEL_ID).forEach(function (el) {
      try { el.remove(); } catch (_e) {}
    });

    document.querySelectorAll("[" + ROOT_ATTR + "='1'], [" + TICKER_ROOT_ATTR + "='1']").forEach(function (el) {
      try { el.remove(); } catch (_e) {}
    });

    panel = null;
    shellEl = null;
    topEl = null;
    bottomEl = null;
    titleEl = null;
    zoneEl = null;
    statusEl = null;
    metaEl = null;
    bodyEl = null;
    tickerBarEl = null;
    tickerLabelEl = null;
    badgeEl = null;
    refreshBtn = null;
    copyBtn = null;
    collapseBtn = null;
  }


  /* --- LOROPI: evitar panel IA duplicado --- */
  function cleanupDuplicateLlamaPanels() {
    try {
      /*
        Limpieza segura:
        solo toca paneles raíz duplicados.
        NO toca [data-llama-commentary-ui], porque esos son elementos internos
        del propio panel y borrarlos hace que desaparezca la interfaz.
      */
      const nodes = Array.prototype.slice.call(
        document.querySelectorAll("#" + PANEL_ID + ", [" + ROOT_ATTR + "]")
      ).filter(function (n) {
        return n && n.nodeType === 1;
      });

      if (!nodes.length) return;

      let keep = null;

      if (panel && document.body.contains(panel)) {
        keep = panel;
      } else {
        keep = nodes[0];
        panel = keep;
      }

      nodes.forEach(function (n) {
        if (n !== keep && n.parentNode) {
          try { n.parentNode.removeChild(n); } catch (_e) {}
        }
      });
    } catch (_e) {}
  }
  /* --- FIN LOROPI: evitar panel IA duplicado --- */


  /* --- LOROPI: aspecto profesional y legible del rótulo --- */
  function ensureProfessionalTickerCss() {
    if (document.getElementById("loropi-professional-ticker-css")) return;

    const css = document.createElement("style");
    css.id = "loropi-professional-ticker-css";
    css.textContent = `
      #llama-commentary-panel .loropi-news-ticker {
        scrollbar-width: none;
        -ms-overflow-style: none;
        text-rendering: geometricPrecision;
        -webkit-font-smoothing: antialiased;
        font-kerning: normal;
      }
      #llama-commentary-panel .loropi-news-ticker::-webkit-scrollbar {
        display: none;
        width: 0;
        height: 0;
      }
      #llama-commentary-panel .loropi-news-ticker::selection {
        background: rgba(255,255,255,.22);
      }
    `;
    document.head.appendChild(css);
  }

  function applyProfessionalButtonLook(btn, mobile) {
    if (!btn) return;

    const size = mobile ? 32 : 30;
    btn.style.width = size + "px";
    btn.style.height = size + "px";
    btn.style.minWidth = size + "px";
    btn.style.borderRadius = "999px";
    btn.style.border = "1px solid rgba(255,255,255,.18)";
    btn.style.background = "linear-gradient(180deg, rgba(255,255,255,.18), rgba(255,255,255,.08))";
    btn.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.14), 0 8px 18px rgba(0,0,0,.22)";
    btn.style.color = "rgba(255,255,255,.96)";
    btn.style.fontSize = mobile ? "15px" : "14px";
    btn.style.fontWeight = "800";
  }

  function applyProfessionalCommentaryLook(mobile) {
    ensureProfessionalTickerCss();

    if (shellEl) {
      shellEl.style.background = "radial-gradient(circle at 50% 12%, rgba(255,255,255,.08), rgba(255,255,255,0) 34%), linear-gradient(180deg, rgba(2,6,12,.08), rgba(2,6,12,.16))";
    }

    if (topEl) {
      topEl.style.background = "linear-gradient(180deg, rgba(2,6,12,.82), rgba(2,6,12,.48), rgba(2,6,12,0))";
    }

    if (bottomEl) {
      bottomEl.style.background = "linear-gradient(180deg, rgba(2,6,12,0), rgba(2,6,12,.42) 26%, rgba(2,6,12,.92))";
    }

    if (titleEl) {
      titleEl.style.color = "rgba(226,232,240,.96)";
      titleEl.style.letterSpacing = mobile ? ".085em" : ".12em";
      titleEl.style.fontWeight = "900";
      titleEl.style.textShadow = "0 2px 4px rgba(0,0,0,.72)";
    }

    if (zoneEl) {
      zoneEl.style.color = "rgba(255,255,255,.94)";
      zoneEl.style.fontWeight = "650";
      zoneEl.style.textShadow = "0 2px 4px rgba(0,0,0,.72)";
    }

    if (statusEl) {
      statusEl.style.color = "rgba(226,232,240,.95)";
      statusEl.style.opacity = "1";
      statusEl.style.fontWeight = "750";
      statusEl.style.padding = mobile ? "6px 8px" : "5px 8px";
      statusEl.style.borderRadius = "999px";
      statusEl.style.background = "rgba(15,23,42,.46)";
      statusEl.style.border = "1px solid rgba(255,255,255,.12)";
      statusEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.10), 0 8px 18px rgba(0,0,0,.16)";
    }

    applyProfessionalButtonLook(refreshBtn, mobile);
    applyProfessionalButtonLook(copyBtn, mobile);
    applyProfessionalButtonLook(collapseBtn, mobile);

    if (metaEl) {
      metaEl.style.color = "rgba(248,250,252,.96)";
      metaEl.style.fontWeight = "650";
      metaEl.style.letterSpacing = ".005em";
      metaEl.style.background = "linear-gradient(180deg, rgba(15,23,42,.72), rgba(8,13,24,.58))";
      metaEl.style.border = "1px solid rgba(255,255,255,.14)";
      metaEl.style.borderRadius = mobile ? "16px" : "14px";
      metaEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.10), 0 12px 26px rgba(0,0,0,.24)";
      metaEl.style.backdropFilter = "blur(12px) saturate(1.14)";
      metaEl.style.webkitBackdropFilter = "blur(12px) saturate(1.14)";
    }

    if (badgeEl) {
      badgeEl.style.fontWeight = "800";
      badgeEl.style.letterSpacing = ".04em";
      badgeEl.style.textTransform = "uppercase";
    }

    if (bodyEl) {
      const tickerH = mobile ? 56 : 48;
      const sidePad = mobile ? 20 : 18;

      bodyEl.classList.add("loropi-news-ticker");
      bodyEl.style.position = "relative";
      bodyEl.style.display = "block";
      bodyEl.style.width = "100%";
      bodyEl.style.boxSizing = "border-box";
      bodyEl.style.height = tickerH + "px";
      bodyEl.style.minHeight = tickerH + "px";
      bodyEl.style.maxHeight = tickerH + "px";
      bodyEl.style.lineHeight = tickerH + "px";
      bodyEl.style.padding = "0 " + sidePad + "px";
      bodyEl.style.borderRadius = mobile ? "18px" : "16px";
      bodyEl.style.fontSize = mobile ? "20px" : "16px";
      bodyEl.style.fontWeight = "750";
      bodyEl.style.letterSpacing = ".01em";
      bodyEl.style.color = "rgba(255,255,255,.99)";
      bodyEl.style.background = "linear-gradient(180deg, rgba(17,24,39,.92), rgba(3,7,18,.92))";
      bodyEl.style.border = "1px solid rgba(255,255,255,.17)";
      bodyEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.13), inset 0 -18px 30px rgba(0,0,0,.24), 0 14px 30px rgba(0,0,0,.32)";
      bodyEl.style.textShadow = "0 2px 4px rgba(0,0,0,.82)";
      bodyEl.style.whiteSpace = "nowrap";
      bodyEl.style.overflowX = "hidden";
      bodyEl.style.overflowY = "hidden";
      bodyEl.style.textOverflow = "clip";
      bodyEl.style.scrollBehavior = "auto";
      bodyEl.style.overscrollBehavior = "none";
      bodyEl.style.webkitMaskImage = "linear-gradient(90deg, transparent 0, #000 " + sidePad + "px, #000 calc(100% - " + sidePad + "px), transparent 100%)";
      bodyEl.style.maskImage = "linear-gradient(90deg, transparent 0, #000 " + sidePad + "px, #000 calc(100% - " + sidePad + "px), transparent 100%)";
    }
  }
  /* --- FIN LOROPI: aspecto profesional y legible del rótulo --- */

  function ensurePanel() {
    cleanupDuplicateLlamaPanels();
    if (panel && document.body.contains(panel)) return panel;

    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.setAttribute(ROOT_ATTR, "1");
    panel.setAttribute(UI_ATTR, "1");
    panel.style.position = "fixed";
    panel.style.zIndex = PANEL_Z;
    panel.style.color = "#f8fafc";
    panel.style.fontFamily = "Inter, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    panel.style.pointerEvents = "auto";
    panel.style.background = "transparent";
    panel.style.border = "none";
    panel.style.boxShadow = "none";
    panel.style.overflow = "hidden";
    panel.style.opacity = "0";
    panel.style.transform = "translateY(10px) scale(.98)";
    panel.style.transition = "opacity .22s ease, transform .22s ease";

    shellEl = document.createElement("div");
    shellEl.setAttribute(UI_ATTR, "1");
    shellEl.style.position = "relative";
    shellEl.style.width = "100%";
    shellEl.style.height = "100%";
    shellEl.style.overflow = "hidden";
    shellEl.style.borderRadius = "inherit";

    topEl = document.createElement("div");
    topEl.setAttribute(UI_ATTR, "1");
    topEl.style.position = "absolute";
    topEl.style.left = "0";
    topEl.style.top = "0";
    topEl.style.right = "0";
    topEl.style.padding = "12px 12px 0";
    topEl.style.background = "linear-gradient(180deg, rgba(0,0,0,.72), rgba(0,0,0,.38), rgba(0,0,0,0))";

    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.justifyContent = "space-between";
    header.style.gap = "8px";

    const left = document.createElement("div");
    left.style.minWidth = "0";
    left.style.flex = "1";

    titleEl = document.createElement("div");
    titleEl.textContent = "Comentario IA";
    titleEl.style.fontSize = "11px";
    titleEl.style.textTransform = "uppercase";
    titleEl.style.letterSpacing = ".10em";
    titleEl.style.opacity = ".88";
    titleEl.style.fontWeight = "800";
    titleEl.style.marginBottom = "4px";
    titleEl.style.textShadow = "0 1px 2px rgba(0,0,0,.5)";

    zoneEl = document.createElement("div");
    zoneEl.textContent = "Zona: automática";
    zoneEl.style.fontSize = "13px";
    zoneEl.style.opacity = ".92";
    zoneEl.style.whiteSpace = "nowrap";
    zoneEl.style.overflow = "hidden";
    zoneEl.style.textOverflow = "ellipsis";
    zoneEl.style.textShadow = "0 1px 2px rgba(0,0,0,.5)";

    left.appendChild(titleEl);
    left.appendChild(zoneEl);

    const right = document.createElement("div");
    right.style.display = "flex";
    right.style.alignItems = "center";
    right.style.gap = "6px";
    right.style.flex = "0 0 auto";

    statusEl = document.createElement("div");
    statusEl.textContent = "Inicializando";
    statusEl.style.fontSize = "11px";
    statusEl.style.opacity = ".82";
    statusEl.style.padding = "8px 2px 0 0";
    statusEl.style.whiteSpace = "nowrap";
    statusEl.style.textShadow = "0 1px 2px rgba(0,0,0,.5)";

    refreshBtn = createButton("↻", "Refrescar comentario");
    copyBtn = createButton("⧉", "Copiar comentarios");
    collapseBtn = createButton(collapsed ? "+" : "−", "Mostrar/ocultar contenido");

    right.appendChild(statusEl);
    right.appendChild(refreshBtn);
    speedMinusBtn = createButton("S−", "Reducir velocidad");
    speedPlusBtn = createButton("S+", "Aumentar velocidad");

    right.appendChild(copyBtn);
    right.appendChild(speedMinusBtn);
    right.appendChild(speedPlusBtn);

    variantsBtn = createButton("▾", "Ver comentarios");
    variantsBtn.style.width = "36px";
    variantsBtn.style.height = "36px";
    variantsBtn.style.minWidth = "36px";
    right.appendChild(variantsBtn);
    right.appendChild(collapseBtn);

    header.appendChild(left);
    header.appendChild(right);
    topEl.appendChild(header);

    bottomEl = document.createElement("div");
    bottomEl.setAttribute(UI_ATTR, "1");
    bottomEl.style.position = "absolute";
    bottomEl.style.left = "0";
    bottomEl.style.right = "0";
    bottomEl.style.bottom = "0";
    bottomEl.style.top = "28%";
    bottomEl.style.padding = "58px 12px 12px";
    bottomEl.style.display = collapsed ? "none" : "flex";
    bottomEl.style.flexDirection = "column";
    bottomEl.style.justifyContent = "flex-end";
    bottomEl.style.background = "linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,.28), rgba(0,0,0,.84))";

    metaEl = document.createElement("div");
    metaEl.style.fontSize = "14px";
    metaEl.style.lineHeight = "1.45";
    metaEl.style.marginBottom = "8px";
    metaEl.style.padding = "10px 12px";
    metaEl.style.borderRadius = "12px";
    metaEl.style.background = "linear-gradient(180deg, rgba(15,23,42,.76), rgba(3,7,18,.64))";
    metaEl.style.border = "1px solid rgba(255,255,255,.14)";
    metaEl.style.backdropFilter = "blur(8px)";
    metaEl.style.webkitBackdropFilter = "blur(8px)";
    metaEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.10), 0 14px 30px rgba(0,0,0,.28)";

    badgeEl = document.createElement("div");
    badgeEl.style.display = "none";
    badgeEl.style.marginBottom = "8px";

    bodyEl = document.createElement("div");
    bodyEl.setAttribute(UI_ATTR, "1");
    bodyEl.className = "loropi-global-ticker-text";
    bodyEl.textContent = "Esperando información de reproducción...";
    startCommentTickerSoon();
    bodyEl.style.fontSize = "15px";
    bodyEl.style.lineHeight = "1.66";
    bodyEl.style.color = "rgba(248,250,252,.98)";
    bodyEl.style.textShadow = "0 1px 2px rgba(0,0,0,.45)";
    bodyEl.style.height = "42px";
    bodyEl.style.minHeight = "42px";
    bodyEl.style.maxHeight = "42px";
    bodyEl.style.lineHeight = "42px";
    bodyEl.style.whiteSpace = "nowrap";
    bodyEl.style.overflowX = "hidden";
    bodyEl.style.overflowY = "hidden";
    bodyEl.style.textOverflow = "clip";
    bodyEl.style.scrollBehavior = "auto";
    bodyEl.style.overscrollBehavior = "none";
    bodyEl.style.padding = "10px 12px 0";
    bodyEl.style.borderRadius = "12px";
    bodyEl.style.background = "rgba(10,14,20,.42)";
    bodyEl.style.backdropFilter = "blur(6px)";
    bodyEl.style.webkitBackdropFilter = "blur(6px)";
    bodyEl.style.maxHeight = "190px";
    bodyEl.style.overflowY = "hidden";
    bodyEl.style.boxShadow = "0 10px 22px rgba(0,0,0,.18)";
    bodyEl.style.transition = "opacity .16s ease, transform .16s ease, filter .16s ease";

    applyProfessionalCommentaryLook(isMobile());

    tickerBarEl = document.createElement("div");
    tickerBarEl.id = "llama-commentary-ticker-bar";
    tickerBarEl.setAttribute(TICKER_ROOT_ATTR, "1");
    tickerBarEl.setAttribute(UI_ATTR, "1");
    tickerBarEl.style.position = "fixed";
    tickerBarEl.style.zIndex = PANEL_Z;
    tickerBarEl.style.pointerEvents = "none";

    tickerLabelEl = document.createElement("div");
    tickerLabelEl.setAttribute(UI_ATTR, "1");
    tickerLabelEl.textContent = "COMENTARIO IA";

    tickerBarEl.appendChild(tickerLabelEl);
    // indicators (dots) for variants
    variantsIndicators = document.createElement("div");
    variantsIndicators.style.display = "flex";
    variantsIndicators.style.gap = "6px";
    variantsIndicators.style.alignItems = "center";
    variantsIndicators.style.pointerEvents = "auto";
    variantsIndicators.style.marginLeft = "8px";
    variantsIndicators.setAttribute(UI_ATTR, "1");
    safeInsertBefore(tickerBarEl, variantsIndicators, bodyEl);
    tickerBarEl.appendChild(bodyEl);

    bottomEl.appendChild(metaEl);
    bottomEl.appendChild(badgeEl);

    shellEl.appendChild(topEl);
    shellEl.appendChild(bottomEl);
    panel.appendChild(shellEl);
    document.body.appendChild(panel);
    try { loropiEnsureLowerThirdBar(); } catch (_e) {}
    document.body.appendChild(tickerBarEl);
    try { loropiEnsureOnlyLowerBandVisible(); } catch (_e) {}

    try { loropiForceLowerThirdTickerFix(); } catch (_e) {}

    bindPress(refreshBtn, function () {
      if (!currentTrack || loading) return;
      currentKey = "";
      requestCommentary(currentTrack, true);
    });

    bindPress(copyBtn, function () {
      copyLastCommentary();
    });

    bindPress(variantsBtn, function () {
      openVariantsModal();
    });

    bindPress(speedMinusBtn, function () {
      saveSpeed(userSpeedPxS - 10);
    });

    bindPress(speedPlusBtn, function () {
      saveSpeed(userSpeedPxS + 10);
    });

    // clicking indicator dots (delegated)
    on(tickerBarEl, "click", function (ev) {
      const target = ev.target;
      if (!target) return;
      const idx = target.getAttribute && target.getAttribute("data-variant-dot");
      if (typeof idx !== "undefined" && idx !== null) {
        const n = parseInt(idx, 10);
        try { showVariant(n); } catch (_e) {}
      }
    });

    bindPress(collapseBtn, function () {
      collapsed = !collapsed;
      try {
        localStorage.setItem("llamaCommentaryCollapsed", collapsed ? "1" : "0");
      } catch (_e) {}

      if (collapseBtn) collapseBtn.textContent = collapsed ? "+" : "−";
      if (bottomEl) bottomEl.style.display = collapsed ? "none" : "flex";
      if (tickerBarEl) tickerBarEl.style.display = "flex";
      loropiForceLowerThirdTickerFix();
      try { loropiEnsureOnlyLowerBandVisible(); } catch (_e) {}
      schedulePosition();
    });

    updateButtons();
    schedulePosition();
    return panel;
  }

  async function copyLastCommentary() {
    if (!lastCommentary) {
      setStatus("Nada que copiar");
      return;
    }

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(lastCommentary);
      } else {
        const ta = document.createElement("textarea");
        ta.value = lastCommentary;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        ta.style.top = "-9999px";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }

      setStatus("Copiado");
      setTimeout(function () {
        if (!loading) setStatus(generatedComments.length ? "Listo" : "Esperando");
      }, 1100);
    } catch (_e) {
      setStatus("No se pudo copiar");
    }
  }
    function keepMenusAbove() {
    [
      ".v-menu__content",
      ".menuable__content__active",
      ".v-dialog__content",
      ".v-overlay",
      ".v-overlay__content",
      ".v-select-list",
      ".v-autocomplete__content",
      ".v-menu",
      ".md-menu-content",
      "[role='menu']",
      "[role='dialog']"
    ].forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (el) {
        if (el && el.style) el.style.setProperty("z-index", MENU_Z, "important");
      });
    });
  }

  function isRectUsable(rect) {
    return rect &&
      rect.width >= 120 &&
      rect.height >= 120 &&
      rect.right > 20 &&
      rect.bottom > 20 &&
      rect.left < window.innerWidth - 20 &&
      rect.top < window.innerHeight - 20;
  }

  function findCover() {
    const selectors = [
      "#containerCoverImage img",
      "#containerCoverImage .itemImage img",
      "#containerCoverImage .itemImage",
      "#containerCoverImage",
      ".now-playing__art img",
      ".now-playing-art img",
      ".playback-view__art img",
      ".playback-art img",
      ".album-art img",
      ".cover-art img",
      ".artwork img",
      ".media-art img",
      ".itemImage img",
      ".itemImage",
      ".v-image img",
      ".v-responsive img"
    ];

    const candidates = [];

    function addCandidate(el, boost) {
      if (!el || !el.getBoundingClientRect) return;
      if (el.closest && el.closest("[" + UI_ATTR + "='1']")) return;

      const rect = el.getBoundingClientRect();
      if (!isRectUsable(rect)) return;

      const ratio = rect.width / Math.max(1, rect.height);
      if (ratio < 0.62 || ratio > 1.50) return;

      const minSide = Math.min(rect.width, rect.height);
      const areaScore = minSide * minSide;
      const squarePenalty = Math.abs(1 - ratio) * areaScore * 5.5;

      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      /*
        Preferimos claramente la carátula grande de la izquierda.
        En la vista dividida de Roon hay zonas cuadradas o fondos en la derecha
        que pueden parecer carátulas; esta puntuación evita que el panel “nazca”
        desde esa zona.
      */
      const leftZone = rect.left < window.innerWidth * 0.58;
      const rightZone = rect.left > window.innerWidth * 0.50;

      const centerPenalty =
        Math.abs(cx - window.innerWidth * 0.28) * 7 +
        Math.abs(cy - window.innerHeight / 2) * 4;

      let score = areaScore - squarePenalty - centerPenalty + (boost || 0);

      if (leftZone) score += 420000;
      if (rightZone) score -= 520000;

      if (el.tagName && el.tagName.toLowerCase() === "img") score += 140000;
      if (el.id === "containerCoverImage") score += 250000;
      if (rect.width >= 220 && rect.height >= 220) score += 30000;
      if (rect.width >= 360 && rect.height >= 360 && leftZone) score += 240000;

      candidates.push({
        el: el,
        rect: rect,
        score: score
      });
    }

    selectors.forEach(function (sel) {
      document.querySelectorAll(sel).forEach(function (node) {
        if (!node || !node.getBoundingClientRect) return;
        if (node.closest && node.closest("[" + UI_ATTR + "='1']")) return;

        const tag = node.tagName ? node.tagName.toLowerCase() : "";

        if (tag === "img") {
          addCandidate(node, 160000);
        } else {
          if (node.querySelectorAll) {
            node.querySelectorAll("img").forEach(function (img) {
              addCandidate(img, 150000);
            });
          }

          addCandidate(node, node.id === "containerCoverImage" ? 35000 : 5000);
        }

        const parent = node.closest && node.closest(
          "#containerCoverImage, .album-art, .cover-art, .artwork, .media-art, .now-playing__art, .now-playing-art, .playback-view__art, .playback-art, .itemImage"
        );

        if (parent && parent !== node) {
          addCandidate(parent, parent.id === "containerCoverImage" ? 25000 : 3000);
        }
      });
    });

    if (!candidates.length) return null;

    candidates.sort(function (a, b) {
      return b.score - a.score;
    });

    return candidates[0];
  }

  function schedulePosition() {
    if (positionRaf) cancelAnimationFrame(positionRaf);
    positionRaf = requestAnimationFrame(positionPanel);
  }




  /* --- LOROPI: lower third global definitivo con espacio reservado --- */
  const LOROPI_LOWER_THIRD_RESERVED_SPACE_20260522 = true;

  function loropiSetImportant(el, prop, value) {
    if (!el || !el.style) return;
    try { el.style.setProperty(prop, value, "important"); }
    catch (_e) { try { el.style[prop] = value; } catch (__e) {} }
  }

  function loropiToggleReservedSpace(enabled) {
    try {
      document.documentElement.classList.toggle("loropi-commentary-reserve", !!enabled);
      document.body.classList.toggle("loropi-commentary-reserve", !!enabled);
    } catch (_e) {}
  }

  function loropiForceLowerThirdTickerFix() {
    if (!document.body || !bodyEl) return;

    const mobile = isMobile();
    loropiToggleReservedSpace(!collapsed);

    if (!tickerBarEl || !document.body.contains(tickerBarEl)) {
      tickerBarEl = document.getElementById("llama-commentary-ticker-bar") || document.createElement("div");
      tickerBarEl.id = "llama-commentary-ticker-bar";
      tickerBarEl.setAttribute(TICKER_ROOT_ATTR, "1");
      tickerBarEl.setAttribute(UI_ATTR, "1");
      document.body.appendChild(tickerBarEl);
    }

    if (!tickerLabelEl || !tickerBarEl.contains(tickerLabelEl)) {
      tickerLabelEl = tickerBarEl.querySelector("[data-loropi-ticker-label='1']") || document.createElement("div");
      tickerLabelEl.setAttribute("data-loropi-ticker-label", "1");
      tickerLabelEl.setAttribute(UI_ATTR, "1");
      tickerLabelEl.textContent = "COMENTARIO IA";
      tickerBarEl.insertBefore(tickerLabelEl, tickerBarEl.firstChild || null);
    }

    if (bodyEl.parentNode !== tickerBarEl) {
      try { tickerBarEl.appendChild(bodyEl); } catch (_e) {}
    }

    bodyEl.classList.add("loropi-global-ticker-text");

    if (badgeEl) {
      badgeEl.textContent = "";
      badgeEl.style.display = "none";
    }

    if (titleEl) {
      titleEl.textContent = "";
      titleEl.style.display = "none";
    }

    if (zoneEl) {
      zoneEl.textContent = "";
      zoneEl.style.display = "none";
    }

    if (topEl) {
      topEl.style.background = "linear-gradient(180deg, rgba(0,0,0,.36), rgba(0,0,0,0))";
      topEl.style.pointerEvents = "auto";
    }

    if (bottomEl) {
      bottomEl.style.display = collapsed ? "none" : "flex";
      bottomEl.style.padding = mobile ? "0 8px 12px" : "0 12px 16px";
      bottomEl.style.top = mobile ? "auto" : "45%";
      bottomEl.style.justifyContent = "flex-end";
      bottomEl.style.background = "linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,.18), rgba(0,0,0,.72))";
      bottomEl.style.pointerEvents = "none";
    }

    if (metaEl) {
      metaEl.style.display = collapsed ? "none" : "block";
      metaEl.style.marginBottom = "0";
      metaEl.style.background = "linear-gradient(180deg, rgba(15,23,42,.74), rgba(3,7,18,.62))";
      metaEl.style.border = "1px solid rgba(255,255,255,.14)";
      metaEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.09), 0 14px 30px rgba(0,0,0,.26)";
      metaEl.style.backdropFilter = "blur(12px) saturate(1.12)";
      metaEl.style.webkitBackdropFilter = "blur(12px) saturate(1.12)";
    }

    if (statusEl && statusEl.parentElement) {
      statusEl.parentElement.style.marginLeft = "auto";
      statusEl.parentElement.style.justifyContent = "flex-end";
      statusEl.parentElement.style.background = "rgba(3,7,18,.42)";
      statusEl.parentElement.style.border = "1px solid rgba(255,255,255,.12)";
      statusEl.parentElement.style.borderRadius = "999px";
      statusEl.parentElement.style.padding = mobile ? "3px" : "4px";
      statusEl.parentElement.style.backdropFilter = "blur(10px)";
      statusEl.parentElement.style.webkitBackdropFilter = "blur(10px)";
    }

    loropiSetImportant(tickerBarEl, "position", "fixed");
    loropiSetImportant(tickerBarEl, "top", "auto");
    loropiSetImportant(tickerBarEl, "bottom", mobile ? "8px" : "12px");
    loropiSetImportant(tickerBarEl, "left", mobile ? "8px" : "clamp(14px, 2.6vw, 42px)");
    loropiSetImportant(tickerBarEl, "right", mobile ? "8px" : "clamp(14px, 2.6vw, 42px)");
    loropiSetImportant(tickerBarEl, "width", "auto");
    loropiSetImportant(tickerBarEl, "height", mobile ? "58px" : "72px");
    loropiSetImportant(tickerBarEl, "max-height", mobile ? "58px" : "72px");
    loropiSetImportant(tickerBarEl, "z-index", "60");
    loropiSetImportant(tickerBarEl, "display", "flex");
    loropiSetImportant(tickerBarEl, "align-items", "center");
    loropiSetImportant(tickerBarEl, "gap", mobile ? "0" : "12px");
    loropiSetImportant(tickerBarEl, "padding", mobile ? "7px" : "8px 10px");
    loropiSetImportant(tickerBarEl, "box-sizing", "border-box");
    loropiSetImportant(tickerBarEl, "border-radius", mobile ? "16px" : "20px");
    loropiSetImportant(tickerBarEl, "background", "radial-gradient(circle at 12% 0%, rgba(56,189,248,.24), transparent 34%), linear-gradient(180deg, rgba(15,23,42,.96), rgba(2,6,23,.96))");
    loropiSetImportant(tickerBarEl, "border", "1px solid rgba(255,255,255,.18)");
    loropiSetImportant(tickerBarEl, "box-shadow", "inset 0 1px 0 rgba(255,255,255,.12), 0 18px 48px rgba(0,0,0,.48)");
    loropiSetImportant(tickerBarEl, "backdrop-filter", "blur(18px) saturate(1.18)");
    loropiSetImportant(tickerBarEl, "-webkit-backdrop-filter", "blur(18px) saturate(1.18)");
    loropiSetImportant(tickerBarEl, "overflow", "hidden");
    loropiSetImportant(tickerBarEl, "pointer-events", "none");
    loropiSetImportant(tickerBarEl, "transform", "none");

    if (tickerLabelEl) {
      tickerLabelEl.style.display = mobile ? "none" : "flex";
      tickerLabelEl.style.alignItems = "center";
      tickerLabelEl.style.justifyContent = "center";
      tickerLabelEl.style.flex = "0 0 auto";
      tickerLabelEl.style.alignSelf = "stretch";
      tickerLabelEl.style.padding = "0 18px";
      tickerLabelEl.style.borderRadius = "15px";
      tickerLabelEl.style.background = "linear-gradient(180deg, rgba(56,189,248,.28), rgba(59,130,246,.16))";
      tickerLabelEl.style.border = "1px solid rgba(125,211,252,.32)";
      tickerLabelEl.style.color = "rgba(240,249,255,.98)";
      tickerLabelEl.style.fontSize = "12px";
      tickerLabelEl.style.fontWeight = "950";
      tickerLabelEl.style.letterSpacing = ".14em";
      tickerLabelEl.style.textTransform = "uppercase";
      tickerLabelEl.style.textShadow = "0 2px 4px rgba(0,0,0,.55)";
      tickerLabelEl.style.whiteSpace = "nowrap";
    }

    const textH = mobile ? 42 : 48;
    bodyEl.style.flex = "1 1 auto";
    bodyEl.style.minWidth = "0";
    bodyEl.style.width = "auto";
    bodyEl.style.height = textH + "px";
    bodyEl.style.minHeight = textH + "px";
    bodyEl.style.maxHeight = textH + "px";
    bodyEl.style.lineHeight = textH + "px";
    bodyEl.style.padding = mobile ? "0 14px" : "0 22px";
    bodyEl.style.boxSizing = "border-box";
    bodyEl.style.borderRadius = mobile ? "12px" : "16px";
    bodyEl.style.background = "linear-gradient(90deg, rgba(255,255,255,.075), rgba(255,255,255,.028))";
    bodyEl.style.border = "1px solid rgba(255,255,255,.11)";
    bodyEl.style.boxShadow = "inset 0 1px 0 rgba(255,255,255,.08)";
    bodyEl.style.color = "rgba(255,255,255,.99)";
    bodyEl.style.fontSize = mobile ? "17px" : "20px";
    bodyEl.style.fontWeight = mobile ? "820" : "850";
    bodyEl.style.letterSpacing = ".006em";
    bodyEl.style.textShadow = "0 2px 5px rgba(0,0,0,.78)";
    bodyEl.style.whiteSpace = "nowrap";
    bodyEl.style.overflowX = "hidden";
    bodyEl.style.overflowY = "hidden";
    bodyEl.style.textOverflow = "clip";
    bodyEl.style.scrollBehavior = "auto";
    bodyEl.style.overscrollBehavior = "none";
    bodyEl.style.webkitMaskImage = mobile
      ? "linear-gradient(90deg, transparent 0, #000 16px, #000 calc(100% - 16px), transparent 100%)"
      : "linear-gradient(90deg, transparent 0, #000 26px, #000 calc(100% - 26px), transparent 100%)";
    bodyEl.style.maskImage = bodyEl.style.webkitMaskImage;
  }
  /* --- FIN LOROPI: lower third global definitivo con espacio reservado --- */


  /* --- LOROPI: asegurar banda inferior fuera de la portada --- */
  const LOROPI_SAFE_LOWER_THIRD_20260522 = true;

  function loropiEnsureLowerThirdBar() {
    if (!document.body || !bodyEl) return;

    if (!tickerBarEl || !document.body.contains(tickerBarEl)) {
      tickerBarEl = document.getElementById("llama-commentary-ticker-bar") || document.createElement("div");
      tickerBarEl.id = "llama-commentary-ticker-bar";
      tickerBarEl.setAttribute(TICKER_ROOT_ATTR, "1");
      tickerBarEl.setAttribute(UI_ATTR, "1");
      document.body.appendChild(tickerBarEl);
    }

    if (!tickerLabelEl || !tickerBarEl.contains(tickerLabelEl)) {
      tickerLabelEl = tickerBarEl.querySelector("[data-loropi-ticker-label='1']") || document.createElement("div");
      tickerLabelEl.setAttribute("data-loropi-ticker-label", "1");
      tickerLabelEl.setAttribute(UI_ATTR, "1");
      tickerLabelEl.textContent = "COMENTARIO IA";
      tickerBarEl.insertBefore(tickerLabelEl, tickerBarEl.firstChild || null);
    }

    if (bodyEl.parentNode !== tickerBarEl) {
      try { tickerBarEl.appendChild(bodyEl); } catch (_e) {}
    }

    bodyEl.classList.add("loropi-global-ticker-text");

    if (badgeEl) {
      badgeEl.textContent = "";
      badgeEl.style.display = "none";
    }

    if (titleEl) {
      titleEl.textContent = "";
      titleEl.style.display = "none";
    }

    if (zoneEl) {
      zoneEl.textContent = "";
      zoneEl.style.display = "none";
    }

    if (bottomEl) {
      bottomEl.style.pointerEvents = "none";
    }

    try {
      if (window.__loropiApplySafeNowPlayingLayout) {
        window.__loropiApplySafeNowPlayingLayout();
      }
    } catch (_e) {}
  }
  /* --- FIN LOROPI: asegurar banda inferior fuera de la portada --- */


  /* --- LOROPI: eliminar visualmente el panel antiguo de portada --- */
  const LOROPI_HIDE_OLD_COVER_PANEL_20260522 = true;

  var loropiHardSetImportant = loropiSetImportant;

  function loropiEnsureOnlyLowerBandVisible() {
    if (!document.body) return;

    if (bodyEl) {
      if (!tickerBarEl || !document.body.contains(tickerBarEl)) {
        tickerBarEl = document.getElementById("llama-commentary-ticker-bar") || document.createElement("div");
        tickerBarEl.id = "llama-commentary-ticker-bar";
        tickerBarEl.setAttribute(TICKER_ROOT_ATTR, "1");
        tickerBarEl.setAttribute(UI_ATTR, "1");
        document.body.appendChild(tickerBarEl);
      }

      if (!tickerLabelEl || !tickerBarEl.contains(tickerLabelEl)) {
        tickerLabelEl = tickerBarEl.querySelector("[data-loropi-ticker-label='1']") || document.createElement("div");
        tickerLabelEl.setAttribute("data-loropi-ticker-label", "1");
        tickerLabelEl.setAttribute(UI_ATTR, "1");
        tickerLabelEl.textContent = "COMENTARIO IA";
        tickerBarEl.insertBefore(tickerLabelEl, tickerBarEl.firstChild || null);
      }

      if (bodyEl.parentNode !== tickerBarEl) {
        try { tickerBarEl.appendChild(bodyEl); } catch (_e) {}
      }

      bodyEl.classList.add("loropi-global-ticker-text");
    }

    if (tickerBarEl) {
      loropiHardSetImportant(tickerBarEl, "display", "flex");
      loropiHardSetImportant(tickerBarEl, "visibility", "visible");
      loropiHardSetImportant(tickerBarEl, "opacity", "1");
      loropiHardSetImportant(tickerBarEl, "pointer-events", "none");
      loropiHardSetImportant(tickerBarEl, "position", "fixed");
      loropiHardSetImportant(tickerBarEl, "top", "auto");
      loropiHardSetImportant(tickerBarEl, "z-index", "60");
    }

    const legacyNodes = [];

    if (panel) legacyNodes.push(panel);
    if (shellEl) legacyNodes.push(shellEl);
    if (topEl) legacyNodes.push(topEl);
    if (bottomEl) legacyNodes.push(bottomEl);
    if (metaEl) legacyNodes.push(metaEl);
    if (badgeEl) legacyNodes.push(badgeEl);
    if (titleEl) legacyNodes.push(titleEl);
    if (zoneEl) legacyNodes.push(zoneEl);
    if (statusEl) legacyNodes.push(statusEl);
    if (refreshBtn) legacyNodes.push(refreshBtn);
    if (copyBtn) legacyNodes.push(copyBtn);
    if (collapseBtn) legacyNodes.push(collapseBtn);

    try {
      document.querySelectorAll("#" + PANEL_ID + ", [" + ROOT_ATTR + "='1']").forEach(function (el) {
        if (legacyNodes.indexOf(el) < 0) legacyNodes.push(el);
      });
    } catch (_e) {}

    legacyNodes.forEach(function (el) {
      if (!el || el === tickerBarEl || el === bodyEl || el === tickerLabelEl) return;

      loropiHardSetImportant(el, "display", "none");
      loropiHardSetImportant(el, "visibility", "hidden");
      loropiHardSetImportant(el, "opacity", "0");
      loropiHardSetImportant(el, "pointer-events", "none");
      loropiHardSetImportant(el, "width", "0px");
      loropiHardSetImportant(el, "height", "0px");
      loropiHardSetImportant(el, "max-width", "0px");
      loropiHardSetImportant(el, "max-height", "0px");
      loropiHardSetImportant(el, "overflow", "hidden");
      loropiHardSetImportant(el, "transform", "none");
    });

    try {
      if (window.__loropiApplySafeNowPlayingLayout) {
        window.__loropiApplySafeNowPlayingLayout();
      }
    } catch (_e) {}
  }
  /* --- FIN LOROPI: eliminar visualmente el panel antiguo de portada --- */

  function positionPanel() {
    ensurePanel();
    keepMenusAbove();

    const cover = findCover();

    let rect = cover && cover.rect ? cover.rect : null;

    if (!rect || !isRectUsable(rect)) {
      const size = Math.min(420, Math.max(260, Math.round(Math.min(window.innerWidth, window.innerHeight) * 0.72)));

      rect = {
        left: Math.max(12, Math.round((window.innerWidth - size) / 2)),
        top: Math.max(72, Math.round((window.innerHeight - size) / 2)),
        width: size,
        height: size
      };
    }

    let radius = "12px";

    try {
      if (cover && cover.el) {
        const cs = window.getComputedStyle(cover.el);
        if (cs && cs.borderRadius && cs.borderRadius !== "0px") {
          radius = cs.borderRadius;
        }
      }
    } catch (_e) {}

    const mobile = isMobile();
    const inset = mobile ? 12 : 16;

    const innerLeft = Math.round(rect.left + inset);
    const innerTop = Math.round(rect.top + inset);
    const innerWidth = Math.max(140, Math.round(rect.width - inset * 2));
    const innerHeight = Math.max(140, Math.round(rect.height - inset * 2));

    const h = collapsed ? Math.min(innerHeight, mobile ? 86 : 74) : innerHeight;

    /*
      Importante:
      quitamos transición de left/top/width/height.
      Así el panel aparece ya en la carátula correcta y no se desplaza
      desde el otro panel de Roon.
    */
    panel.style.transition = "opacity .22s ease, transform .22s ease";

    panel.style.display = "block";
    panel.style.visibility = "visible";
    panel.style.pointerEvents = "auto";
    panel.style.position = "fixed";
    panel.style.left = innerLeft + "px";
    panel.style.top = innerTop + "px";
    panel.style.width = innerWidth + "px";
    panel.style.height = h + "px";
    panel.style.maxWidth = innerWidth + "px";
    panel.style.maxHeight = h + "px";
    panel.style.borderRadius = radius;
    panel.style.opacity = "1";
    panel.style.transform = "translateY(0) scale(1)";
    panel.style.overflow = "hidden";
    panel.style.zIndex = PANEL_Z;

    if (shellEl) {
      shellEl.style.width = "100%";
      shellEl.style.height = "100%";
      shellEl.style.borderRadius = "inherit";
      shellEl.style.overflow = "hidden";
    }

    if (topEl) {
      topEl.style.left = "0";
      topEl.style.right = "0";
      topEl.style.top = "0";
      topEl.style.padding = mobile ? "8px 8px 0" : "12px 12px 0";
      topEl.style.boxSizing = "border-box";
    }

    if (bottomEl) {
      bottomEl.style.left = "0";
      bottomEl.style.right = "0";
      bottomEl.style.bottom = "0";
      bottomEl.style.display = collapsed ? "none" : "flex";
      bottomEl.style.top = mobile ? "auto" : "28%";
      bottomEl.style.padding = mobile ? "28px 8px 8px" : "48px 12px 14px";
      bottomEl.style.boxSizing = "border-box";
      bottomEl.style.overflow = "hidden";
    }

    if (titleEl) titleEl.style.fontSize = mobile ? "15px" : "11px";
    if (zoneEl) zoneEl.style.fontSize = mobile ? "17px" : "13px";

    if (statusEl) {
      statusEl.style.fontSize = mobile ? "14px" : "11px";
      statusEl.style.maxWidth = mobile ? "150px" : "180px";
      statusEl.style.overflow = "hidden";
      statusEl.style.textOverflow = "ellipsis";
    }

    if (metaEl) {
      metaEl.style.display = collapsed ? "none" : "block";
      metaEl.style.fontSize = mobile ? "17px" : "14px";
      metaEl.style.width = "100%";
      metaEl.style.boxSizing = "border-box";
    }

    if (bodyEl) {
      bodyEl.style.fontSize = mobile ? "19px" : "15px";
      bodyEl.style.lineHeight = mobile ? "1.62" : "1.66";
      bodyEl.style.width = "100%";
      bodyEl.style.boxSizing = "border-box";
      bodyEl.style.maxHeight = Math.max(110, Math.round(innerHeight * (mobile ? 0.30 : 0.40))) + "px";
      const tickerH = mobile ? 50 : 42;
      bodyEl.style.fontSize = mobile ? "19px" : "15px";
      bodyEl.style.lineHeight = tickerH + "px";
      bodyEl.style.width = "100%";
      bodyEl.style.boxSizing = "border-box";
      bodyEl.style.height = tickerH + "px";
      bodyEl.style.minHeight = tickerH + "px";
      bodyEl.style.maxHeight = tickerH + "px";
      bodyEl.style.padding = "0 12px";
      bodyEl.style.whiteSpace = "nowrap";
      bodyEl.style.overflowX = "hidden";
      bodyEl.style.overflowY = "hidden";
      bodyEl.style.textOverflow = "clip";
    }
    try { loropiForceLowerThirdTickerFix(); } catch (_e) {}
    try { loropiEnsureLowerThirdBar(); } catch (_e) {}
    try { loropiEnsureOnlyLowerBandVisible(); } catch (_e) {}
  }

  function parseTrackFromZones(zones) {
    if (!Array.isArray(zones) || !zones.length) return null;

    const tracks = [];

    for (let i = 0; i < zones.length; i++) {
      const zone = zones[i];
      if (!zone || !zone.now_playing || !zone.now_playing.three_line) continue;

      const three = zone.now_playing.three_line;
      const title = clean(three.line1 || "");
      const artist = clean(three.line2 || "");
      const album = clean(three.line3 || "");

      if (!title && !artist && !album) continue;
      if (norm(title) === "now playing") continue;
      if (norm(title) === "nothing playing") continue;

      tracks.push({
        zoneId: zone.zone_id || "",
        zoneName: clean(zone.display_name || ""),
        title,
        artist,
        album
      });
    }

    if (!tracks.length) return null;

    // Prioridad 1: mantener la misma zona bloqueada.
    // El fallo errático venía de coger siempre la primera zona del array.
    if (lockedZoneId) {
      const byZone = tracks.find(function (t) {
        return t.zoneId && t.zoneId === lockedZoneId;
      });

      if (byZone) return byZone;
    }

    // Prioridad 2: mantener la misma pista aunque Roon mande metadatos parciales.
    if (currentTrack) {
      const same = tracks.find(function (t) {
        return sameTrack(t, currentTrack);
      });

      if (same) return same;
    }

    return tracks[0];
  }

  async function fetchOneCommentary(track, index, signal) {
    const res = await fetch("/api/llama/commentary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || "",
        single_comment: true,
        comment_index: index
      }),
      signal: signal || undefined
    });

    const text = await res.text();
    try {
      return JSON.parse(text || "{}");
    } catch (_e) {
      return {
        ok: false,
        pending: true,
        message: "Respuesta no válida del servidor.",
        comment_index: index,
        total_comments: 3
      };
    }
  }

  async function fetchOneCommentaryStream(track, index, handlers, signal) {
    const res = await fetch("/api/llama/commentary/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream"
      },
      body: JSON.stringify({
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || "",
        single_comment: true,
        comment_index: index
      }),
      signal: signal || undefined
    });

    if (!res.ok || !res.body || !res.body.getReader) {
      throw new Error("stream_not_available");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalData = null;

    function dispatchBlock(block) {
      if (!block) return;

      let eventName = "message";
      const dataLines = [];
      const lines = block.split(/\r?\n/);

      lines.forEach(function (line) {
        if (line.indexOf("event:") === 0) {
          eventName = line.slice(6).trim() || "message";
        } else if (line.indexOf("data:") === 0) {
          dataLines.push(line.slice(5).trimStart());
        }
      });

      if (!dataLines.length) return;

      let data = {};
      try {
        data = JSON.parse(dataLines.join("\n") || "{}");
      } catch (_e) {
        data = {};
      }

      if (eventName === "start" && handlers && handlers.onStart) {
        handlers.onStart(data);
        return;
      }

      if (eventName === "facts" && handlers && handlers.onFacts) {
        handlers.onFacts(data);
        return;
      }

      if (eventName === "chunk" && handlers && handlers.onChunk) {
        handlers.onChunk(data.text || "", data.full || "", data);
        return;
      }

      if (eventName === "done") {
        finalData = data;
        if (handlers && handlers.onDone) handlers.onDone(data);
      }
    }

    while (true) {
      const part = await reader.read();
      if (part.done) break;

      buffer += decoder.decode(part.value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";

      blocks.forEach(dispatchBlock);
    }

    buffer += decoder.decode();
    if (buffer.trim()) dispatchBlock(buffer);

    return finalData || {
      ok: false,
      pending: true,
      message: "La respuesta streaming terminó sin cierre.",
      comment_index: index,
      total_comments: 3
    };
  }

  async function fetchBatchCommentary(track, signal) {
    const res = await fetch("/api/llama/commentary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || ""
      }),
      signal: signal || undefined
    });

    const text = await res.text();
    try {
      return JSON.parse(text || "{}");
    } catch (_e) {
      return {
        ok: false,
        pending: true,
        message: "Respuesta no válida del servidor.",
        commentaries: []
      };
    }
  }

  async function fetchBatchCommentaryStream(track, handlers, signal) {
    const res = await fetch("/api/llama/commentary/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream"
      },
      body: JSON.stringify({
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || ""
      }),
      signal: signal || undefined
    });

    if (!res.ok || !res.body || !res.body.getReader) {
      throw new Error("stream_not_available");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalData = null;

    function dispatchBlock(block) {
      if (!block) return;

      let eventName = "message";
      const dataLines = [];
      const lines = block.split(/\r?\n/);

      lines.forEach(function (line) {
        if (line.indexOf("event:") === 0) {
          eventName = line.slice(6).trim() || "message";
        } else if (line.indexOf("data:") === 0) {
          dataLines.push(line.slice(5).trimStart());
        }
      });

      if (!dataLines.length) return;

      let data = {};
      try {
        data = JSON.parse(dataLines.join("\n") || "{}");
      } catch (_e) {
        data = {};
      }

      if (eventName === "start" && handlers && handlers.onStart) {
        handlers.onStart(data);
        return;
      }

      if (eventName === "facts" && handlers && handlers.onFacts) {
        handlers.onFacts(data);
        return;
      }

      if (eventName === "chunk" && handlers && handlers.onChunk) {
        handlers.onChunk(data.text || "", data.full || "", data);
        return;
      }

      if (eventName === "done") {
        finalData = data;
        if (handlers && handlers.onDone) handlers.onDone(data);
      }
    }

    while (true) {
      const part = await reader.read();
      if (part.done) break;

      buffer += decoder.decode(part.value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";

      blocks.forEach(dispatchBlock);
    }

    buffer += decoder.decode();
    if (buffer.trim()) dispatchBlock(buffer);

    return finalData || {
      ok: false,
      pending: true,
      message: "La respuesta streaming terminó sin cierre.",
      commentaries: []
    };
  }

  function waitReadable(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const timer = setTimeout(function () {
        cleanup();
        resolve();
      }, ms);

      function onAbort() {
        clearTimeout(timer);
        cleanup();
        reject(new DOMException("Aborted", "AbortError"));
      }

      function cleanup() {
        if (signal) {
          try { signal.removeEventListener("abort", onAbort); } catch (_e) {}
        }
      }

      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function estimateReadTimeMs(text) {
    const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
    if (!words) return COMMENT_MIN_AFTER_FINISH_MS;

    // We must precisely match the real ticker logic so the next comment is triggered
    // right after the previous one finishes scrolling.
    if (bodyEl) {
      const clientWidth = bodyEl.clientWidth || window.innerWidth - 60;

      // Calculate exact text width by using a temporary hidden span with the same styles
      let exactScrollWidth = 0;
      try {
        const temp = document.createElement("span");
        temp.style.visibility = "hidden";
        temp.style.position = "absolute";
        temp.style.whiteSpace = "nowrap";
        temp.style.fontFamily = window.getComputedStyle(bodyEl).fontFamily;
        temp.style.fontSize = window.getComputedStyle(bodyEl).fontSize;
        temp.style.fontWeight = window.getComputedStyle(bodyEl).fontWeight;
        temp.style.letterSpacing = window.getComputedStyle(bodyEl).letterSpacing;
        temp.textContent = text;
        document.body.appendChild(temp);
        // El padding de bodyEl afecta al maxScroll
        const style = window.getComputedStyle(bodyEl);
        const paddingLeft = parseFloat(style.paddingLeft) || 0;
        const paddingRight = parseFloat(style.paddingRight) || 0;
        exactScrollWidth = temp.offsetWidth + paddingLeft + paddingRight;
        document.body.removeChild(temp);
      } catch (_e) {
        // Fallback
        exactScrollWidth = (text || "").length * 10;
      }

      const maxScroll = Math.max(0, exactScrollWidth - clientWidth);

      if (maxScroll > COMMENT_TICKER_MIN_OVERFLOW_PX) {
        const duration = Math.round(maxScroll * 1000 / userSpeedPxS);
        // El tiempo es: delay inicial (250) + duracion animacion + tiempo de desvanecimiento (80 de swapText) + margen
        return COMMENT_TICKER_START_DELAY_MS + duration + COMMENT_TICKER_RESTART_PAUSE_MS + 250;
      }
    }

    // Fallback if no scroll happens
    const wordsPerMinute = 180;
    const msPerWord = 60000 / wordsPerMinute;
    const estimated = Math.round(words * msPerWord);

    return Math.max(
      COMMENT_MIN_AFTER_FINISH_MS,
      Math.min(COMMENT_MAX_AFTER_FINISH_MS, estimated)
    );
  }

  function delayBeforeNextComment(commentInfo) {
    const now = Date.now();
    const finishedAt = commentInfo && commentInfo.finishedAt ? commentInfo.finishedAt : now;
    const elapsedSinceFinish = Math.max(0, now - finishedAt);
    const readTime = estimateReadTimeMs(commentInfo && commentInfo.text ? commentInfo.text : "");

    const remaining = readTime - elapsedSinceFinish;
    return Math.max(
      COMMENT_MIN_AFTER_FINISH_MS,
      remaining
    );
  }

  function startLoop(startIndex) {
    clearLoop();

    if (!generatedComments.length) return;

    loopIndex = typeof startIndex === "number" ? startIndex : generatedComments.length - 1;

    function next() {
      if (!currentTrack || !generatedComments.length || loading || variantsOpen) return;

      loopIndex = (loopIndex + 1) % generatedComments.length;
      if (!generatedComments[loopIndex]) {
         // Si el siguiente comentario está vacío, avanza de nuevo
         const initialIndex = loopIndex;
         while(!generatedComments[loopIndex]) {
             loopIndex = (loopIndex + 1) % generatedComments.length;
             if (loopIndex === initialIndex) break; // evitar loop infinito si todos vacios
         }
      }
      swapText(generatedComments[loopIndex]);
      lastCommentary = commentaryCopyText(generatedComments);
      setStatus("Listo · " + (loopIndex + 1) + "/" + generatedComments.length);

      const delay = estimateReadTimeMs(generatedComments[loopIndex]);
      loopTimer = setTimeout(next, delay);
    }

    const initialDelay = estimateReadTimeMs(generatedComments[loopIndex]);
    loopTimer = setTimeout(next, initialDelay);
  }


  /* --- LOROPI: autoscroll horizontal tipo noticias --- */
  let commentTickerRaf = 0;
  let commentTickerTimer = null;
  let commentTickerToken = 0;

  function commentTickerMaxScroll() {
    if (!bodyEl) return 0;
    return Math.max(0, Math.ceil(bodyEl.scrollWidth - bodyEl.clientWidth));
  }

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

  function scheduleCommentTickerPass(token, delay) {
    if (!bodyEl || collapsed) return;

    commentTickerTimer = setTimeout(function () {
      commentTickerTimer = null;

      if (token !== commentTickerToken || !bodyEl || collapsed) return;

      const maxScroll = commentTickerMaxScroll();
      if (maxScroll <= COMMENT_TICKER_MIN_OVERFLOW_PX) {
        try { bodyEl.scrollLeft = 0; } catch (_e) {}
        return;
      }

      const duration = Math.round(maxScroll * 1000 / userSpeedPxS);

      const start = performance.now();

      function tick(now) {
        if (token !== commentTickerToken || !bodyEl || collapsed) {
          commentTickerRaf = 0;
          return;
        }

        const t = Math.max(0, Math.min(1, (now - start) / duration));

        try {
          bodyEl.scrollLeft = Math.round(maxScroll * t);
        } catch (_e) {}

        if (t < 1) {
          commentTickerRaf = requestAnimationFrame(tick);
        } else {
          commentTickerRaf = 0;
          commentTickerTimer = setTimeout(function () {
            commentTickerTimer = null;

            if (token !== commentTickerToken || !bodyEl || collapsed) return;

            try { bodyEl.scrollLeft = 0; } catch (_e) {}
            scheduleCommentTickerPass(token, COMMENT_TICKER_START_DELAY_MS);
          }, COMMENT_TICKER_RESTART_PAUSE_MS);
        }
      }

      try { bodyEl.scrollLeft = 0; } catch (_e) {}
      commentTickerRaf = requestAnimationFrame(tick);
    }, delay);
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
  /* --- FIN LOROPI: autoscroll horizontal tipo noticias --- */

  /* --- LOROPI: transición SOLO de la caja de comentarios --- */
  let commentBoxToken = 0;
  let commentBoxTimer = null;
  let commentBoxRaf = 0;
  let commentBoxReady = true;
  let commentBoxPendingText = "";
  let commentBoxPendingToken = 0;
  let commentBoxPaintPromise = null;
  let commentBoxPaintResolve = null;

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

    bodyEl.style.transition = "opacity .12s ease, transform .12s ease, filter .12s ease";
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
    }, 130);

    return token;
  }

  function queueCommentBoxStreamText(text, token) {
    if (!token) token = commentBoxToken;

    commentBoxPendingToken = token;
    commentBoxPendingText = text || "";

    if (!commentBoxReady) return;

    flushCommentBoxText(token);
  }

  // Variants modal UI
  function buildVariantsModal() {
    if (variantsModal) return;
    variantsModal = document.createElement("div");
    variantsModal.style.position = "fixed";
    variantsModal.style.left = "0";
    variantsModal.style.top = "0";
    variantsModal.style.right = "0";
    variantsModal.style.bottom = "0";
    variantsModal.style.background = "rgba(0,0,0,0.6)";
    variantsModal.style.zIndex = 9999;
    variantsModal.style.display = "none";
    variantsModal.setAttribute(UI_ATTR, "1");

    const box = document.createElement("div");
    box.style.width = "min(880px, 92%)";
    box.style.margin = "6vh auto";
    box.style.background = "#081018";
    box.style.border = "1px solid rgba(255,255,255,.08)";
    box.style.padding = "18px";
    box.style.borderRadius = "12px";
    box.style.boxShadow = "0 18px 40px rgba(0,0,0,.7)";
    box.style.color = "#fff";
    box.style.maxHeight = "80vh";
    box.style.overflow = "auto";

    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.justifyContent = "space-between";
    header.style.alignItems = "center";
    header.style.marginBottom = "12px";

    const h = document.createElement("div");
    h.textContent = "Variantes de comentario";
    h.style.fontWeight = "800";
    h.style.fontSize = "18px";

    const controls = document.createElement("div");
    controls.style.display = "flex";
    controls.style.gap = "8px";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.textContent = "◀";
    prevBtn.title = "Anterior";
    prevBtn.style.cursor = "pointer";

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.textContent = "▶";
    nextBtn.title = "Siguiente";
    nextBtn.style.cursor = "pointer";

    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "✕";
    close.title = "Cerrar";
    close.style.background = "transparent";
    close.style.border = "none";
    close.style.color = "#fff";
    close.style.fontSize = "20px";
    close.style.cursor = "pointer";
    close.setAttribute(UI_ATTR, "1");

    controls.appendChild(prevBtn);
    controls.appendChild(nextBtn);
    controls.appendChild(close);

    header.appendChild(h);
    header.appendChild(controls);

    const list = document.createElement("div");
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "12px";

    for (let i = 0; i < 3; i++) {
      const item = document.createElement("div");
      item.style.display = "block"; // Asegurar que sea visible
      item.style.padding = "12px";
      item.style.background = "linear-gradient(180deg, rgba(255,255,255,.02), rgba(255,255,255,.01))";
      item.style.border = "1px solid rgba(255,255,255,.04)";
      item.style.borderRadius = "10px";
      item.style.minHeight = "64px";
      item.style.whiteSpace = "normal";
      item.style.fontSize = "15px";
      item.setAttribute("data-variant-index", String(i));

      const meta = document.createElement("div");
      meta.style.fontSize = "12px";
      meta.style.opacity = ".86";
      meta.style.marginBottom = "6px";
      meta.textContent = "Comentario " + (i + 1) + "/3";

      const txt = document.createElement("div");
      txt.style.whiteSpace = "normal";
      txt.style.lineHeight = "1.5";
      txt.style.color = "#e6eef8";
      txt.textContent = "";

      const actions = document.createElement("div");
      actions.style.marginTop = "8px";
      actions.style.display = "flex";
      actions.style.gap = "8px";

      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = "Copiar";
      copy.style.cursor = "pointer";

      copy.addEventListener("click", function () {
        try { navigator.clipboard.writeText(txt.textContent || ""); setStatus("Copiado"); } catch (_e) {}
      });

      actions.appendChild(copy);

      item.appendChild(meta);
      item.appendChild(txt);
      item.appendChild(actions);
      list.appendChild(item);
    }

    box.appendChild(header);
    box.appendChild(list);
    variantsModal.appendChild(box);
    document.body.appendChild(variantsModal);

    // events
    close.addEventListener("click", function () { closeVariantsModal(); });
    prevBtn.addEventListener("click", function () { prevVariant(); });
    nextBtn.addEventListener("click", function () { nextVariant(); });
    variantsModal.addEventListener("click", function (ev) {
      if (ev.target === variantsModal) closeVariantsModal();
    });
  }

  function openVariantsModal() {
    buildVariantsModal();
    variantsOpen = true;
    try { cancelCommentTicker(true); } catch (_e) {}
    try { clearLoop(); } catch (_e) {}
    // populate
    const items = variantsModal.querySelectorAll("[data-variant-index]");
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      const txt = el.querySelector("div:nth-child(2)");
      const v = generatedComments[i] || "(no disponible aún)";
      if (txt) txt.textContent = v;
    }
    updateVariantIndicators();
    variantsModal.style.display = "block";
  }

  function closeVariantsModal() {
    variantsOpen = false;
    if (variantsModal) variantsModal.style.display = "none";
    // resume ticker for current comment
    try { startCommentTickerSoon(commentBoxToken); } catch (_e) {}
    // restart loop if we have comments
    try { if (generatedComments && generatedComments.length) startLoop(); } catch (_e) {}
  }

  function createVariantDot(idx) {
    const d = document.createElement("div");
    d.setAttribute("data-variant-dot", String(idx));
    d.style.width = "10px";
    d.style.height = "10px";
    d.style.borderRadius = "999px";
    d.style.background = "rgba(255,255,255,.18)";
    d.style.cursor = "pointer";
    d.style.display = "inline-block";
    d.style.boxShadow = "0 1px 2px rgba(0,0,0,.4)";
    return d;
  }

  function updateVariantIndicators() {
    if (!variantsIndicators) return;
    variantsIndicators.innerHTML = "";
    for (let i = 0; i < 3; i++) {
      const dot = createVariantDot(i);
      if (generatedComments[i]) {
        dot.style.opacity = "1";
        dot.title = "Ver comentario " + (i + 1);
      } else {
        dot.style.opacity = "0.36";
        dot.title = "Comentario " + (i + 1) + " (no disponible aún)";
      }
      if (i === variantsIndex) {
        dot.style.background = "rgba(96,165,250,.98)";
        dot.style.transform = "scale(1.18)";
      }
      variantsIndicators.appendChild(dot);
    }
  }

  async function showVariant(idx) {
    if (!generatedComments || !generatedComments.length) return;
    const i = Math.max(0, Math.min(2, idx));
    variantsIndex = i;
    const text = generatedComments[i] || "(no disponible aún)";
    // paint into comment box and await paint
    commentBoxPendingToken = ++commentBoxToken;
    commentBoxPendingText = text;
    commentBoxReady = true;
    flushCommentBoxText(commentBoxPendingToken);
    if (commentBoxPaintPromise) await commentBoxPaintPromise;
    lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
    setStatus("Listo · " + (i + 1) + "/" + generatedComments.length);
    updateVariantIndicators();
  }

  function prevVariant() { showVariant((variantsIndex + 3 - 1) % 3); }
  function nextVariant() { showVariant((variantsIndex + 1) % 3); }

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
  /* --- FIN LOROPI: transición SOLO de la caja de comentarios --- */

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

          // Al primer chunk real empieza la transición SOLO de la caja de comentarios.
          if (!visualToken) {
            visualToken = beginCommentBoxTransitionOnFirstChunk(index);
          }

          streamedText = full || (streamedText + (_chunk || "")) || streamedText || "";
          setStatus("Redactando " + index + "/3");

          // Si la transición aún está terminando, el texto queda preparado
          // y aparece en cuanto la caja termina el fundido.
          queueCommentBoxStreamText(streamedText || PENDING_TEXT, visualToken);

          if (variantsOpen) {
            refreshVariantsModal(index - 1, streamedText);
          }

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

      // Prioridad absoluta: pintar el primer comentario cuanto antes.
      // No lanzamos 2/3 ni 3/3 todavía para no saturar Ollama/proxy.
      const one = await getOneComment(track, 1, controller, seq);

      if (seq !== requestSeq) return;

      await finishCommentBoxStreamText(one.text, one.visualToken);
      generatedComments[0] = one.text;

      lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
      setStatus("Listo · 1/3");
      loading = false;
      updateButtons();
      try { updateVariantIndicators(); } catch (_e) {}
      try { startCommentTickerSoon(one.visualToken); } catch (_e) {}

      // Arranca el bucle ya con el primer comentario visible.
      startLoop(0);

      // Comentarios extra en segundo plano, después de que el 1/3 ya se vea.
      setStatus("Preparando 2/3");
      const twoResult = await fetchOneCommentary(track, 2, controller ? controller.signal : null)
        .catch(function () { return { commentary: "" }; });

      if (seq !== requestSeq) return;

      generatedComments[1] = clean((twoResult && twoResult.commentary) || "");
      lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
      setStatus(generatedComments[1] ? "Listo · 2/3" : "Listo · 1/3");
      updateButtons();
      try { updateVariantIndicators(); } catch (_e) {}
      startLoop(0); // Update display with new comment

      setStatus("Preparando 3/3");
      const threeResult = await fetchOneCommentary(track, 3, controller ? controller.signal : null)
        .catch(function () { return { commentary: "" }; });

      if (seq !== requestSeq) return;

      generatedComments[2] = clean((threeResult && threeResult.commentary) || "");
      lastCommentary = commentaryCopyText(generatedComments.filter(Boolean));
      setStatus("Listo · " + generatedComments.filter(Boolean).length + "/3");
      updateButtons();
      try { updateVariantIndicators(); } catch (_e) {}
      startLoop(0); // Update display with new comment

      activeController = null;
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

  function handleZones(zones) {
    const track = parseTrackFromZones(zones);

    if (!track) {
      emptyPolls += 1;

      if (loading || currentTrack || emptyPolls < EMPTY_GRACE_POLLS) {
        schedulePosition();
        return;
      }

      currentTrack = null;
      currentKey = "";
      lockedZoneId = "";
      pendingDifferentKey = "";
      pendingDifferentCount = 0;
      generatedComments = [];
      lastCommentary = "";
      clearLoop();
      clearActiveRequest();

      setMeta(null);
      setBadge(false);
      setStatus("Sin reproducción");
      setText("Activa la extensión y reproduce una pista.");
      updateButtons();
      schedulePosition();
      return;
    }

    emptyPolls = 0;

    if (currentTrack && sameTrack(track, currentTrack)) {
      currentTrack = mergeTrack(currentTrack, track);
      if (!lockedZoneId && track.zoneId) lockedZoneId = track.zoneId;
      pendingDifferentKey = "";
      pendingDifferentCount = 0;
      setMeta(currentTrack);
      schedulePosition();
      return;
    }

    if (loading) {
      pendingTrack = track;
      requestSeq += 1;
      clearActiveRequest();
      loading = false;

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

      schedulePosition();
      return;
    }

    const newKey = trackKey(track);

    if (currentKey && newKey && newKey !== currentKey) {
      if (newKey === pendingDifferentKey) {
        pendingDifferentCount += 1;
      } else {
        pendingDifferentKey = newKey;
        pendingDifferentCount = 1;
      }

      if (pendingDifferentCount < NEW_TRACK_CONFIRM_POLLS) {
        schedulePosition();
        return;
      }
    }

    pendingDifferentKey = "";
    pendingDifferentCount = 0;
    requestCommentary(track, false);
    schedulePosition();
  }

  function requestZoneUpdate() {
    if (socket && socket.connected) {
      try { socket.emit("getZone"); } catch (_e) {}
    }
  }

  function connectSocket() {
    ensurePanel();

    if (typeof io === "undefined") {
      setStatus("Sin Socket.IO");
      setText("Socket.IO no está disponible en esta vista.");
      return;
    }

    if (socket) {
      try {
        socket.off("connect");
        socket.off("disconnect");
        socket.off("connect_error");
        socket.off("zoneStatus");
        socket.close();
      } catch (_e) {}
      socket = null;
    }

    socket = io();

    socket.on("connect", function () {
      setStatus("Conectado");
      requestZoneUpdate();
      schedulePosition();
    });

    socket.on("disconnect", function () {
      if (!loading) setStatus("Desconectado");
    });

    socket.on("connect_error", function () {
      setStatus("Error de conexión");
    });

    socket.on("zoneStatus", handleZones);
  }

  function startPositionWatcher() {
    if (posTimer) clearInterval(posTimer);
    posTimer = setInterval(schedulePosition, 900);
  }

  /* --- LOROPI: Inyección dinámica de CSS y redimensionado de pantalla --- */
  function injectFooterStyles() {
    if (document.getElementById("loropi-nowplaying-safe-layout")) return;
    const style = document.createElement("style");
    style.id = "loropi-nowplaying-safe-layout";
    style.textContent = `
      :root {
        --loropi-band-h: 62px;
        --loropi-band-gap: 10px;
      }

      html,
      body {
        width: 100%;
        height: 100%;
        overflow: hidden !important;
      }

      #isPlaying {
        will-change: transform !important;
        transform-origin: top left !important;
      }

      #llama-commentary-ticker-bar {
        position: fixed !important;
        left: clamp(14px, 2.2vw, 34px) !important;
        right: clamp(14px, 2.2vw, 34px) !important;
        top: auto !important;
        bottom: var(--loropi-band-gap) !important;
        width: auto !important;
        height: var(--loropi-band-h) !important;
        max-height: var(--loropi-band-h) !important;
        z-index: 60 !important;
        display: flex !important;
        align-items: center !important;
        gap: 10px !important;
        padding: 7px 9px !important;
        box-sizing: border-box !important;
        border-radius: 18px !important;
        background:
          radial-gradient(circle at 10% 0%, rgba(56,189,248,.22), transparent 34%),
          linear-gradient(180deg, rgba(15,23,42,.96), rgba(2,6,23,.96)) !important;
        border: 1px solid rgba(255,255,255,.17) !important;
        box-shadow:
          inset 0 1px 0 rgba(255,255,255,.12),
          0 14px 38px rgba(0,0,0,.46) !important;
        backdrop-filter: blur(16px) saturate(1.16) !important;
        -webkit-backdrop-filter: blur(16px) saturate(1.16) !important;
        overflow: hidden !important;
        pointer-events: none !important;
        transform: none !important;
      }

      #llama-commentary-ticker-bar [data-loropi-ticker-label="1"] {
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        align-self: stretch !important;
        flex: 0 0 auto !important;
        padding: 0 16px !important;
        border-radius: 14px !important;
        background: linear-gradient(180deg, rgba(56,189,248,.28), rgba(59,130,246,.16)) !important;
        border: 1px solid rgba(125,211,252,.30) !important;
        color: rgba(240,249,255,.98) !important;
        font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif !important;
        font-size: 12px !important;
        font-weight: 950 !important;
        letter-spacing: .13em !important;
        text-transform: uppercase !important;
        white-space: nowrap !important;
        text-shadow: 0 2px 4px rgba(0,0,0,.58) !important;
      }

      #llama-commentary-ticker-bar .loropi-global-ticker-text {
        flex: 1 1 auto !important;
        min-width: 0 !important;
        width: auto !important;
        height: 44px !important;
        min-height: 44px !important;
        max-height: 44px !important;
        line-height: 44px !important;
        padding: 0 20px !important;
        box-sizing: border-box !important;
        border-radius: 14px !important;
        background: linear-gradient(90deg, rgba(255,255,255,.075), rgba(255,255,255,.026)) !important;
        border: 1px solid rgba(255,255,255,.10) !important;
        box-shadow: inset 0 1px 0 rgba(255,255,255,.08) !important;
        color: rgba(255,255,255,.99) !important;
        font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif !important;
        font-size: 19px !important;
        font-weight: 850 !important;
        letter-spacing: .005em !important;
        text-shadow: 0 2px 5px rgba(0,0,0,.78) !important;
        white-space: nowrap !important;
        overflow-x: hidden !important;
        overflow-y: hidden !important;
        text-overflow: clip !important;
        scrollbar-width: none !important;
        -ms-overflow-style: none !important;
        -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%) !important;
        mask-image: linear-gradient(90deg, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%) !important;
      }

      #llama-commentary-ticker-bar .loropi-global-ticker-text::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }

      @media (max-width: 760px) {
        :root {
          --loropi-band-h: 54px;
          --loropi-band-gap: 8px;
        }

        #llama-commentary-ticker-bar {
          left: 8px !important;
          right: 8px !important;
          border-radius: 15px !important;
          padding: 6px !important;
          gap: 0 !important;
        }

        #llama-commentary-ticker-bar [data-loropi-ticker-label="1"] {
          display: none !important;
        }

        #llama-commentary-ticker-bar .loropi-global-ticker-text {
          height: 40px !important;
          min-height: 40px !important;
          max-height: 40px !important;
          line-height: 40px !important;
          padding: 0 14px !important;
          border-radius: 12px !important;
          font-size: 16px !important;
          font-weight: 820 !important;
          -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 16px, #000 calc(100% - 16px), transparent 100%) !important;
          mask-image: linear-gradient(90deg, transparent 0, #000 16px, #000 calc(100% - 16px), transparent 100%) !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  var setImportant = loropiSetImportant;

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function applySafeLayout() {
    var isPlaying = document.getElementById("isPlaying");
    var notPlaying = document.getElementById("notPlaying");
    var band = document.getElementById("llama-commentary-ticker-bar");

    var vw = window.innerWidth || document.documentElement.clientWidth || 1;
    var vh = window.innerHeight || document.documentElement.clientHeight || 1;
    var mobile = vw <= 760;

    var bandH = mobile ? 54 : 62;
    var bandGap = mobile ? 8 : 10;
    var reserve = bandH + bandGap + (mobile ? 8 : 12);

    if (band) {
      setImportant(band, "position", "fixed");
      setImportant(band, "top", "auto");
      setImportant(band, "bottom", bandGap + "px");
      setImportant(band, "height", bandH + "px");
      setImportant(band, "max-height", bandH + "px");
      setImportant(band, "z-index", "60");
      setImportant(band, "transform", "none");
    }

    var scale = clamp((vh - reserve) / vh, 0.72, 1);
    var scaledWidth = 100 / scale;

    [isPlaying, notPlaying].forEach(function (el) {
      if (!el) return;

      setImportant(el, "position", "fixed");
      setImportant(el, "left", "0");
      setImportant(el, "top", "0");
      setImportant(el, "width", scaledWidth + "vw");
      setImportant(el, "height", "100vh");
      setImportant(el, "max-height", "100vh");
      setImportant(el, "overflow", "hidden");
      setImportant(el, "transform-origin", "top left");
      setImportant(el, "transform", "scale(" + scale + ")");
      setImportant(el, "box-sizing", "border-box");
    });

    document.documentElement.style.setProperty("--loropi-band-h", bandH + "px");
    document.documentElement.style.setProperty("--loropi-band-gap", bandGap + "px");
  }

  window.__loropiApplySafeNowPlayingLayout = applySafeLayout;
  /* --- FIN LOROPI --- */

  function boot() {
    injectFooterStyles();
    applySafeLayout();

    removeOldPanel();
    ensurePanel();
    connectSocket();
    startPositionWatcher();

    on(window, "resize", function () {
      applySafeLayout();
      schedulePosition();
    });
    on(window, "scroll", schedulePosition, { passive: true });

    on(window, "focus", function () {
      requestZoneUpdate();
      schedulePosition();
      applySafeLayout();
    });

    on(document, "visibilitychange", function () {
      if (!document.hidden) {
        requestZoneUpdate();
        schedulePosition();
        applySafeLayout();
      }
    });

    on(window, "orientationchange", function () {
      setTimeout(applySafeLayout, 80);
      setTimeout(applySafeLayout, 300);
    }, { passive: true });

    setInterval(applySafeLayout, 350);

    setStatus("Esperando");
    setText("Esperando información de reproducción...");
    updateButtons();
    schedulePosition();
  }

  window.__llamaCommentaryDestroy = function () {
    try { loropiToggleReservedSpace(false); } catch (_e) {}
    cancelCommentTicker(true);
    clearLoop();
    clearActiveRequest();

    try { if (posTimer) clearInterval(posTimer); } catch (_e) {}
    try { if (positionRaf) cancelAnimationFrame(positionRaf); } catch (_e) {}

    try {
      if (socket) {
        socket.off("connect");
        socket.off("disconnect");
        socket.off("connect_error");
        socket.off("zoneStatus");
        socket.close();
      }
    } catch (_e) {}

    destroyFns.forEach(function (fn) {
      try { fn(); } catch (_e) {}
    });

    destroyFns = [];
    removeOldPanel();

    // Eliminar estilos y resetear layouts al destruir
    const style = document.getElementById("loropi-nowplaying-safe-layout");
    if (style) style.remove();
    var isPlaying = document.getElementById("isPlaying");
    var notPlaying = document.getElementById("notPlaying");
    [isPlaying, notPlaying].forEach(function (el) {
      if (!el) return;
      el.style.transform = "";
      el.style.position = "";
      el.style.width = "";
      el.style.height = "";
    });
  };

  if (document.readyState === "loading") {
    on(document, "DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
