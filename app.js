// app.js actualizado
"use strict";

const http = require("http");
const { execSync } = require("child_process");

// Setup general variables
var defaultListenPort = 8080;

var core, transport;
var pairStatus = 0;
var zoneStatus = [];
var zoneList = [];

// Anti-duplicate transport settings guard (agresivo)
const CHANGE_SETTING_LOCK_MS = parseInt(
  process.env.CHANGE_SETTING_LOCK_MS || "1500",
  10
);
const CHANGE_SETTING_REPEAT_WINDOW_MS = parseInt(
  process.env.CHANGE_SETTING_REPEAT_WINDOW_MS || "4000",
  10
);

var settingsGuardByZone = {};

// Llama bridge config
const LLAMA_PROXY_HOST = process.env.LLAMA_PROXY_HOST || "127.0.0.1";
const LLAMA_PROXY_PORT = parseInt(process.env.LLAMA_PROXY_PORT || "8099", 10);
const LLAMA_PROXY_TIMEOUT_MS = parseInt(
  process.env.LLAMA_PROXY_TIMEOUT_MS || "120000",
  10
);

function proxyLlamaCommentary(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const options = {
      host: LLAMA_PROXY_HOST,
      port: LLAMA_PROXY_PORT,
      path: "/api/llama/commentary",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    };

    const req = http.request(options, function(proxyRes) {
      let raw = "";

      proxyRes.on("data", function(chunk) {
        raw += chunk;
      });

      proxyRes.on("end", function() {
        try {
          const parsed = JSON.parse(raw || "{}");
          resolve(parsed);
        } catch (_err) {
          reject(new Error("invalid proxy json"));
        }
      });
    });

    req.setTimeout(LLAMA_PROXY_TIMEOUT_MS, function() {
      req.destroy(new Error("llama proxy timeout"));
    });

    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function proxyLlamaCommentaryStreamEvents(payload, handlers) {
  return new Promise(function(resolve) {
    const body = JSON.stringify(payload || {});
    const options = {
      host: LLAMA_PROXY_HOST,
      port: LLAMA_PROXY_PORT,
      path: "/api/llama/commentary/stream",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    };

    let settled = false;
    let rawBuffer = "";

    function finish() {
      if (settled) return;
      settled = true;
      resolve();
    }

    function emitBlock(block) {
      if (!block || !block.trim()) return;

      var ev = "message";
      var data = null;
      var lines = block.split(/\r?\n/);

      for (var i = 0; i < lines.length; i++) {
        var line = lines[i] || "";
        if (!line) continue;

        if (line.indexOf("event:") === 0) {
          ev = line.slice(6).trim() || "message";
        } else if (line.indexOf("data:") === 0) {
          data = line.slice(5).trim();
        }
      }

      var parsed = null;
      if (data != null) {
        try {
          parsed = JSON.parse(data);
        } catch (_e) {
          parsed = { raw: data };
        }
      }

      if (handlers && typeof handlers.onEvent === "function") {
        handlers.onEvent(ev, parsed, block);
      }

      if (ev === "done") finish();
    }

    const req = http.request(options, function(proxyRes) {
      proxyRes.on("data", function(chunk) {
        rawBuffer += chunk.toString("utf8");
        var parts = rawBuffer.split(/\r?\n\r?\n/);
        rawBuffer = parts.pop() || "";
        for (var i = 0; i < parts.length; i++) {
          emitBlock(parts[i]);
        }
      });

      proxyRes.on("end", function() {
        if (rawBuffer.trim()) emitBlock(rawBuffer);
        finish();
      });

      proxyRes.on("error", function(err) {
        console.error("llama stream proxy response error:", err.message);
        if (handlers && typeof handlers.onError === "function") {
          handlers.onError("llama_stream_proxy_response_error");
        }
        finish();
      });
    });

    req.setTimeout(Math.max(LLAMA_PROXY_TIMEOUT_MS, 180000), function() {
      req.destroy(new Error("llama proxy stream timeout"));
    });

    req.on("error", function(err) {
      console.error("llama stream bridge error:", err.message);
      if (handlers && typeof handlers.onError === "function") {
        handlers.onError("llama_stream_bridge_failed");
      }
      finish();
    });

    req.write(body);
    req.end();
  });
}

function writeClientSseHead(res) {
  if (res.headersSent) return;
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      "Pragma": "no-cache",
      "Expires": "0",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    if (res.flushHeaders) res.flushHeaders();
    if (res.socket) res.socket.setNoDelay(true);
  } catch (_e) {}
}

function writeClientSse(res, eventName, payload) {
  try {
    if (res.writableEnded) return;
    writeClientSseHead(res);
    res.write("event: " + eventName + "\n");
    res.write("data: " + JSON.stringify(payload || {}) + "\n\n");
    if (typeof res.flush === "function") res.flush();
  } catch (_e) {}
}

var sharedCommentaryStreams = new Map();

function makeCommentaryKey(payload) {
  payload = payload || {};

  var wantsSingle =
    payload.single_comment === true ||
    payload.single_comment === "1" ||
    payload.single_comment === 1 ||
    payload.comment_index !== undefined ||
    payload.index !== undefined;

  var commentIndex = parseInt(
    payload.comment_index !== undefined ? payload.comment_index : payload.index,
    10
  );

  if (!Number.isFinite(commentIndex) || commentIndex < 1) {
    commentIndex = 1;
  }

  return [
    String(payload.title || "").trim(),
    String(payload.artist || "").trim(),
    String(payload.album || "").trim(),
    wantsSingle ? "single" : "batch",
    wantsSingle ? String(commentIndex) : "0"
  ].join("||");
}

function broadcastSharedStream(stream, eventName, payload) {
  stream.lastEventAt = Date.now();

  if (eventName === "start") stream.startPayload = payload || {};
  if (eventName === "facts") stream.factsPayload = payload || {};
  if (eventName === "chunk" && payload) {
    stream.lastChunkPayload = payload;
    if (typeof payload.full === "string") stream.lastFullText = payload.full;
    else if (typeof payload.text === "string") stream.lastFullText += payload.text;
  }
  if (eventName === "done") {
    stream.donePayload = payload || {};
    stream.ended = true;
  }

  stream.clients.forEach(function(clientRes) {
    writeClientSse(clientRes, eventName, payload);
    if (eventName === "done") {
      try {
        if (!clientRes.writableEnded) clientRes.end();
      } catch (_e) {}
    }
  });

  if (eventName === "done") {
    if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer);
    stream.cleanupTimer = setTimeout(function() {
      sharedCommentaryStreams.delete(stream.key);
    }, 15000);
  }
}

function attachClientToSharedCommentary(payload, clientRes) {
  var key = makeCommentaryKey(payload);
  var stream = sharedCommentaryStreams.get(key);

  if (!stream) {
    stream = {
      key: key,
      payload: payload,
      clients: new Set(),
      startPayload: null,
      factsPayload: null,
      lastChunkPayload: null,
      lastFullText: "",
      donePayload: null,
      ended: false,
      cleanupTimer: null,
      lastEventAt: Date.now()
    };

    sharedCommentaryStreams.set(key, stream);

    proxyLlamaCommentaryStreamEvents(payload, {
      onEvent: function(ev, parsed) {
        broadcastSharedStream(stream, ev, parsed || {});
      },
      onError: function(message) {
        broadcastSharedStream(stream, "done", {
          ok: false,
          pending: false,
          commentary: stream.lastFullText || "",
          error: message || "llama_stream_bridge_failed"
        });
      }
    }).finally(function() {
      if (!stream.ended) {
        broadcastSharedStream(stream, "done", {
          ok: true,
          pending: false,
          commentary: stream.lastFullText || ""
        });
      }
    });
  }

  if (stream.cleanupTimer) {
    clearTimeout(stream.cleanupTimer);
    stream.cleanupTimer = null;
  }

  stream.clients.add(clientRes);
  writeClientSseHead(clientRes);

  if (stream.startPayload) writeClientSse(clientRes, "start", stream.startPayload);
  if (stream.factsPayload) writeClientSse(clientRes, "facts", stream.factsPayload);

  if (stream.lastChunkPayload) {
    writeClientSse(clientRes, "chunk", {
      text: stream.lastFullText || stream.lastChunkPayload.full || stream.lastChunkPayload.text || "",
      full: stream.lastFullText || stream.lastChunkPayload.full || stream.lastChunkPayload.text || ""
    });
  }

  if (stream.donePayload) {
    writeClientSse(clientRes, "done", stream.donePayload);
    try {
      if (!clientRes.writableEnded) clientRes.end();
    } catch (_e) {}
    return;
  }

  clientRes.on("close", function() {
    stream.clients.delete(clientRes);
    if (!stream.clients.size && stream.ended) {
      if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer);
      stream.cleanupTimer = setTimeout(function() {
        sharedCommentaryStreams.delete(stream.key);
      }, 3000);
    }
  });
}

function getZoneStateById(zone_id) {
  var i;
  for (i = 0; i < zoneStatus.length; i++) {
    if (zoneStatus[i] && zoneStatus[i].zone_id === zone_id) {
      return zoneStatus[i];
    }
  }
  return null;
}

function normalizeBooleanString(value) {
  if (value === true || value === "true") return "true";
  if (value === false || value === "false") return "false";
  return null;
}

function normalizeLoopValue(value) {
  if (value == null) return null;
  value = String(value).toLowerCase();
  if (value === "disabled" || value === "loop" || value === "loop_one") {
    return value;
  }
  return null;
}

function normalizeSettingValue(setting, value) {
  if (setting === "shuffle" || setting === "auto_radio") {
    return normalizeBooleanString(value);
  }
  if (setting === "loop") {
    return normalizeLoopValue(value);
  }
  return null;
}

function getCurrentSettingValue(zone_id, setting) {
  var zone = getZoneStateById(zone_id);
  if (!zone || !zone.settings) return null;

  if (setting === "shuffle" || setting === "auto_radio") {
    return normalizeBooleanString(zone.settings[setting]);
  }

  if (setting === "loop") {
    return normalizeLoopValue(zone.settings.loop);
  }

  return null;
}

function ensureZoneSettingsObject(zone_id) {
  var zone = getZoneStateById(zone_id);
  if (!zone) return null;
  if (!zone.settings) zone.settings = {};
  return zone;
}

function getSettingsGuard(zone_id) {
  if (!settingsGuardByZone[zone_id]) {
    settingsGuardByZone[zone_id] = {
      inflight: {},
      lastSentAt: {},
      lastSentValue: {}
    };
  }
  return settingsGuardByZone[zone_id];
}

function markSettingSent(zone_id, setting, value) {
  var guard = getSettingsGuard(zone_id);
  guard.lastSentAt[setting] = Date.now();
  guard.lastSentValue[setting] = value;
}

function wasRecentlySent(zone_id, setting, value) {
  var guard = getSettingsGuard(zone_id);
  var lastValue = guard.lastSentValue[setting];
  var lastAt = guard.lastSentAt[setting] || 0;
  if (lastValue !== value) return false;
  return Date.now() - lastAt < CHANGE_SETTING_REPEAT_WINDOW_MS;
}

function lockSetting(zone_id, setting) {
  var guard = getSettingsGuard(zone_id);
  guard.inflight[setting] = true;
  setTimeout(function() {
    var guard2 = getSettingsGuard(zone_id);
    guard2.inflight[setting] = false;
  }, CHANGE_SETTING_LOCK_MS);
}

function setCurrentSettingValue(zone_id, setting, value) {
  var zone = ensureZoneSettingsObject(zone_id);
  if (!zone) return;

  if (setting === "shuffle" || setting === "auto_radio") {
    zone.settings[setting] = value === "true";
  } else if (setting === "loop") {
    zone.settings.loop = value;
  }
}

function emitZoneStatus() {
  io.emit("zoneStatus", zoneStatus);
}

function buildSettingsPayload(setting, normalizedValue) {
  var payload = {};
  if (setting === "shuffle" || setting === "auto_radio") {
    payload[setting] = normalizedValue === "true";
  } else if (setting === "loop") {
    payload.loop = normalizedValue;
  }
  return payload;
}

// Setup command line options
var commandLineArgs = require("command-line-args");
var commandLineUsage = require("command-line-usage");

var optionDefinitions = [
  {
    name: "help",
    alias: "h",
    type: Boolean,
    description: "Display this usage guide."
  },
  {
    name: "port",
    alias: "p",
    type: Number,
    description: "Port to listen on."
  }
];

var options = commandLineArgs(optionDefinitions);

var usage = commandLineUsage([
  {
    header: "Roon Web Controller",
    content:
      "A web based controller for the Roon Music Player.\n\nUsage: {bold node app.js <options>}"
  },
  {
    header: "Options",
    optionList: optionDefinitions
  },
  {
    content:
      "Project home: {underline https://github.com/pluggemi/roon-web-controller}"
  }
]);

if (options.help) {
  console.log(usage);
  process.exit();
}

// Read config file
var config = require("config");

var configPort = config.get("server.port");

// Determine listen port
var listenPort;
if (options.port) {
  listenPort = options.port;
} else if (configPort) {
  listenPort = configPort;
} else {
  listenPort = defaultListenPort;
}

// Setup Express
var express = require("express");
var bodyParser = require("body-parser");

var app = express();
app.use(express.static("public"));
app.use(bodyParser.json());

app.use(function(req, res, next) {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept"
  );
  next();
});

// Setup Socket IO
var server = http.createServer(app);
var io = require("socket.io").listen(server);

// ---------- Manejo del error EADDRINUSE ----------
function startServer(port) {
  server.listen(port, function() {
    console.log("Listening on port " + port);
  });

  server.on("error", function(err) {
    if (err.code === "EADDRINUSE") {
      console.error("Port " + port + " is already in use. Exiting.");
      process.exit(1);
    } else {
      throw err;
    }
  });
}
startServer(listenPort);

// Setup Roon
var RoonApi = require("node-roon-api");
var RoonApiImage = require("node-roon-api-image");
var RoonApiStatus = require("node-roon-api-status");
var RoonApiTransport = require("node-roon-api-transport");
var RoonApiBrowse = require("node-roon-api-browse");

var roon = new RoonApi({
  extension_id: "com.pluggemi.web.controller",
  display_name: "Web Controller",
  display_version: "1.2.13",
  publisher: "Mike Plugge",
  email: "masked",
  website: "https://github.com/pluggemi/roon-web-controller",

  core_paired: function(core_) {
    core = core_;

    pairStatus = true;
    io.emit("pairStatus", { pairEnabled: pairStatus });

    transport = core_.services.RoonApiTransport;

    transport.subscribe_zones(function(response, data) {
      var i, x, y, zone_id, display_name, item;

      if (response == "Subscribed") {
        for (x in data.zones) {
          zone_id = data.zones[x].zone_id;
          display_name = data.zones[x].display_name;
          item = {};
          item.zone_id = zone_id;
          item.display_name = display_name;

          zoneList.push(item);
          zoneStatus.push(data.zones[x]);
        }

        removeDuplicateList(zoneList, "zone_id");
        removeDuplicateStatus(zoneStatus, "zone_id");
      } else if (response == "Changed") {
        for (i in data) {
          if (i == "zones_changed" || i == "zones_seek_changed") {
            for (x in data.zones_changed) {
              for (y in zoneStatus) {
                if (zoneStatus[y].zone_id == data.zones_changed[x].zone_id) {
                  zoneStatus[y] = data.zones_changed[x];
                }
              }
            }
            io.emit("zoneStatus", zoneStatus);
          } else if (i == "zones_added") {
            for (x in data.zones_added) {
              zone_id = data.zones_added[x].zone_id;
              display_name = data.zones_added[x].display_name;

              item = {};
              item.zone_id = zone_id;
              item.display_name = display_name;

              zoneList.push(item);
              zoneStatus.push(data.zones_added[x]);
            }

            removeDuplicateList(zoneList, "zone_id");
            removeDuplicateStatus(zoneStatus, "zone_id");
          } else if (i == "zones_removed") {
            for (x in data.zones_removed) {
              zoneList = zoneList.filter(function(zone) {
                return zone.zone_id != data.zones_removed[x];
              });
              zoneStatus = zoneStatus.filter(function(zone) {
                return zone.zone_id != data.zones_removed[x];
              });
              delete settingsGuardByZone[data.zones_removed[x]];
            }
            removeDuplicateList(zoneList, "zone_id");
            removeDuplicateStatus(zoneStatus, "zone_id");
          }
        }
      }
    });
  },

  core_unpaired: function() {
    pairStatus = false;
    io.emit("pairStatus", { pairEnabled: pairStatus });
  }
});

var svc_status = new RoonApiStatus(roon);

roon.init_services({
  required_services: [RoonApiTransport, RoonApiImage, RoonApiBrowse],
  provided_services: [svc_status]
});

svc_status.set_status("Extension enabled", false);

roon.start_discovery();

// Remove duplicates from zoneList array
function removeDuplicateList(array, property) {
  var x;
  var new_array = [];
  var lookup = {};

  for (x in array) {
    lookup[array[x][property]] = array[x];
  }

  for (x in lookup) {
    new_array.push(lookup[x]);
  }

  zoneList = new_array;
  io.emit("zoneList", zoneList);
}

// Remove duplicates from zoneStatus array
function removeDuplicateStatus(array, property) {
  var x;
  var new_array = [];
  var lookup = {};

  for (x in array) {
    lookup[array[x][property]] = array[x];
  }

  for (x in lookup) {
    new_array.push(lookup[x]);
  }

  zoneStatus = new_array;
  io.emit("zoneStatus", zoneStatus);
}

function refresh_browse(zone_id, options, callback) {
  options = Object.assign(
    {
      hierarchy: "browse",
      zone_or_output_id: zone_id
    },
    options
  );

  core.services.RoonApiBrowse.browse(options, function(error, payload) {
    if (error) {
      console.log("Roon browse error:", error && (error.message || error));
      if (payload && typeof payload === "object") {
        console.log("Roon browse payload keys:", Object.keys(payload).join(", "));
      } else if (payload !== undefined) {
        console.log("Roon browse payload type:", typeof payload);
      }
      return;
    }

    if (payload.action == "list") {
      var listoffset;
      if (payload.list.display_offset > 0) {
        listoffset = payload.list.display_offset;
      } else {
        listoffset = 0;
      }

      core.services.RoonApiBrowse.load(
        {
          hierarchy: "browse",
          offset: listoffset,
          set_display_offset: listoffset
        },
        function(_error2, payload2) {
          callback(payload2);
        }
      );
    }
  });
}

function load_browse(listoffset, callback) {
  core.services.RoonApiBrowse.load(
    {
      hierarchy: "browse",
      offset: listoffset,
      set_display_offset: listoffset
    },
    function(_error, payload) {
      callback(payload);
    }
  );
}

// ---------------------------- WEB SOCKET --------------
io.on("connection", function(socket) {
  socket.emit("pairStatus", { pairEnabled: pairStatus });
  socket.emit("zoneList", zoneList);
  socket.emit("zoneStatus", zoneStatus);

  socket.on("getZone", function() {
    socket.emit("zoneStatus", zoneStatus);
  });

  socket.on("changeVolume", function(msg) {
    if (!transport || !msg) return;
    transport.change_volume(msg.output_id, "absolute", msg.volume);
  });

  socket.on("changeSetting", function(msg) {
    if (!transport || !msg || !msg.zone_id || !msg.setting) return;

    var zone_id = msg.zone_id;
    var setting = String(msg.setting);
    var normalizedValue = normalizeSettingValue(setting, msg.value);

    if (normalizedValue === null) return;

    var currentValue = getCurrentSettingValue(zone_id, setting);
    var guard = getSettingsGuard(zone_id);

    if (currentValue === normalizedValue) {
      return;
    }

    if (wasRecentlySent(zone_id, setting, normalizedValue)) {
      return;
    }

    if (guard.inflight[setting]) {
      return;
    }

    lockSetting(zone_id, setting);
    markSettingSent(zone_id, setting, normalizedValue);
    setCurrentSettingValue(zone_id, setting, normalizedValue);
    emitZoneStatus();

    transport.change_settings(
      zone_id,
      buildSettingsPayload(setting, normalizedValue),
      function(output) {
        if (output === "Success") {
          console.log(
            "[changeSetting] applied",
            zone_id,
            setting,
            normalizedValue
          );
        } else if (output) {
          console.log(
            "[changeSetting] callback",
            zone_id,
            setting,
            normalizedValue,
            output
          );
        }
      }
    );
  });

  socket.on("goPrev", function(msg) {
    if (!transport) return;
    transport.control(msg, "previous");
  });

  socket.on("goNext", function(msg) {
    if (!transport) return;
    transport.control(msg, "next");
  });

  socket.on("goPlayPause", function(msg) {
    if (!transport) return;
    transport.control(msg, "playpause");
  });

  socket.on("goPlay", function(msg) {
    if (!transport) return;
    transport.control(msg, "play");
  });

  socket.on("goPause", function(msg) {
    if (!transport) return;
    transport.control(msg, "pause");
  });

  socket.on("goStop", function(msg) {
    if (!transport) return;
    transport.control(msg, "stop");
  });
});

// Web Routes
app.get("/", function(req, res) {
  res.sendFile(__dirname + "/public/fullscreen.html");
});

app.get("/roonapi/getImage", function(req, res) {
  core.services.RoonApiImage.get_image(
    req.query.image_key,
    { scale: "fit", width: 1080, height: 1080, format: "image/jpeg" },
    function(_cb, contentType, body) {
      res.contentType = contentType;
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(body, "binary");
    }
  );
});

app.get("/roonapi/getImage4k", function(req, res) {
  core.services.RoonApiImage.get_image(
    req.query.image_key,
    { scale: "fit", width: 2160, height: 2160, format: "image/jpeg" },
    function(_cb, contentType, body) {
      res.contentType = contentType;
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(body, "binary");
    }
  );
});

app.post("/roonapi/goRefreshBrowse", function(req, res) {
  refresh_browse(req.body.zone_id, req.body.options, function(payload) {
    res.send({ data: payload });
  });
});

app.post("/roonapi/goLoadBrowse", function(req, res) {
  load_browse(req.body.listoffset, function(payload) {
    res.send({ data: payload });
  });
});

// Llama bridge route
app.options("/api/llama/commentary", function(req, res) {
  res.sendStatus(204);
});

app.options("/api/llama/commentary/stream", function(req, res) {
  res.sendStatus(204);
});


/* LOROPI_COMMENTARY_500_PROXY_PATCH_START */
/*
  Parche LoroPI:
  Evita 500 en /api/llama/commentary y /api/llama/commentary/stream.
  Hace de puente estable hacia el proxy real en 127.0.0.1:8099.
  Si el proxy falla, devuelve respuesta válida en vez de romper la web.
*/
app.use(["/api/llama/commentary", "/api/llama/commentary/stream"], async function loropiCommentarySafeProxy(req, res, next) {
  if (req.method !== "POST") return next();

  const isStream = String(req.originalUrl || req.url || "").split("?")[0].endsWith("/stream");

  function fallbackText(msg) {
    return msg || "Comentario IA no disponible ahora mismo. Revisa el proxy de comentarios y Ollama.";
  }

  function fallbackJson(payload, msg, extra) {
    const text = fallbackText(msg);
    const idx = Number(payload && payload.comment_index ? payload.comment_index : 1) || 1;

    console.warn(`[Llama Bridge] Fallback triggered for idx ${idx}: ${msg}`);

    const base = Object.assign({
      ok: false,
      pending: true,
      message: text,
      proxy_fallback: true
    }, extra || {});

    if (payload && payload.single_comment) {
      return Object.assign(base, {
        commentary: text,
        comment_index: idx,
        total_comments: 3
      });
    }

    return Object.assign(base, {
      commentary: text,
      commentaries: [text]
    });
  }

  function sendSseFallback(msg) {
    if (res.headersSent) return;
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.write("event: start\n");
    res.write("data: {\"ok\":false,\"proxy_fallback\":true}\n\n");
    res.write("event: chunk\n");
    res.write("data: " + JSON.stringify({ text: fallbackText(msg), full: fallbackText(msg) }) + "\n\n");
    res.write("event: done\n");
    res.write("data: " + JSON.stringify({ ok: false, proxy_fallback: true, commentary: fallbackText(msg), commentaries: [fallbackText(msg)] }) + "\n\n");
    res.end();
  }

  async function readPayload() {
    if (req.body && typeof req.body === "object" && Object.keys(req.body).length) {
      return req.body;
    }

    return await new Promise((resolve) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (_e) {
          resolve({});
        }
      });
      req.on("error", () => resolve({}));
    });
  }

  async function fetchWithTimeout(url, options, ms) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => {
      try { controller.abort(); } catch (_e) {}
    }, ms || 120000) : null;

    try {
      return await fetch(url, Object.assign({}, options || {}, controller ? { signal: controller.signal } : {}));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function collectStreamAsJson(payload) {
    const streamUrl = "http://127.0.0.1:8099/api/llama/commentary/stream";
    const upstream = await fetchWithTimeout(streamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream"
      },
      body: JSON.stringify(payload || {})
    }, 120000);

    if (!upstream.ok || !upstream.body || !upstream.body.getReader) {
      return null;
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    let finalData = null;

    function dispatch(block) {
      if (!block) return;

      let eventName = "message";
      const dataLines = [];

      block.split(/\r?\n/).forEach((line) => {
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

      if (eventName === "chunk") {
        full = data.full || full || data.text || "";
      }

      if (eventName === "done") {
        finalData = data;
      }
    }

    while (true) {
      const part = await reader.read();
      if (part.done) break;

      buffer += decoder.decode(part.value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      blocks.forEach(dispatch);
    }

    buffer += decoder.decode();
    if (buffer.trim()) dispatch(buffer);

    const commentary = String((finalData && finalData.commentary) || full || "").trim();
    const commentaries = finalData && Array.isArray(finalData.commentaries) ? finalData.commentaries : null;

    if (!commentary && !commentaries) return null;

    if (payload && payload.single_comment) {
      return {
        ok: true,
        commentary: commentary || (commentaries && commentaries[0]) || "",
        comment_index: Number(payload.comment_index || 1) || 1,
        total_comments: 3,
        from_stream_fallback: true
      };
    }

    return {
      ok: true,
      commentary: commentary || (commentaries && commentaries[0]) || "",
      commentaries: commentaries || [commentary],
      from_stream_fallback: true
    };
  }

  try {
    const payload = await readPayload();
    const upstreamUrl = "http://127.0.0.1:8099" + (req.originalUrl || req.url || "/api/llama/commentary");

    console.log(`[Llama Bridge] Forwarding request to ${upstreamUrl} (isStream: ${isStream})`);

    const upstream = await fetchWithTimeout(upstreamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": isStream ? "text/event-stream" : "application/json"
      },
      body: JSON.stringify(payload || {})
    }, isStream ? 180000 : 120000);

    if (isStream) {
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");

      if (!upstream.ok || !upstream.body) {
        return sendSseFallback("El proxy de comentarios respondió mal: HTTP " + upstream.status);
      }

      const { Readable } = require("node:stream");
      return Readable.fromWeb(upstream.body).pipe(res);
    }

    const text = await upstream.text().catch(() => "");

    if (!upstream.ok) {
      const recovered = await collectStreamAsJson(payload).catch(() => null);
      if (recovered) return res.status(200).json(recovered);

      return res.status(200).json(
        fallbackJson(payload, "El proxy de comentarios respondió con HTTP " + upstream.status, {
          upstream_status: upstream.status,
          upstream_body: text.slice(0, 500)
        })
      );
    }

    try {
      return res.status(200).json(JSON.parse(text || "{}"));
    } catch (_e) {
      return res.status(200).json(
        fallbackJson(payload, "El proxy devolvió una respuesta no JSON.", {
          upstream_body: text.slice(0, 500)
        })
      );
    }
  } catch (err) {
    const msg = err && err.name === "AbortError"
      ? "Tiempo agotado esperando al proxy de comentarios."
      : "No se pudo conectar con el proxy de comentarios en 127.0.0.1:8099.";

    if (isStream) return sendSseFallback(msg);
    return res.status(200).json(fallbackJson({}, msg, {
      error: err && err.message ? err.message : String(err)
    }));
  }
});
/* LOROPI_COMMENTARY_500_PROXY_PATCH_END */


app.post("/api/llama/commentary/stream", function(req, res) {
  var body = req.body || {};
  attachClientToSharedCommentary({
    title: body.title || "",
    artist: body.artist || "",
    album: body.album || "",
    single_comment: body.single_comment,
    comment_index: body.comment_index,
    index: body.index
  }, res);
});

app.post("/api/llama/commentary", async function(req, res) {
  try {
    var body = req.body || {};
    var data = await proxyLlamaCommentary({
      title: body.title || "",
      artist: body.artist || "",
      album: body.album || "",
      single_comment: body.single_comment,
      comment_index: body.comment_index,
      index: body.index
    });

    if (!data || typeof data !== "object") {
      return res.status(502).json({
        ok: false,
        error: "invalid_proxy_response"
      });
    }

    res.json(data);
  } catch (err) {
    console.error("llama bridge error:", err.message);
    res.status(500).json({
      ok: false,
      error: "llama_bridge_failed"
    });
  }
});

app.use(
  "/jquery/jquery.min.js",
  express.static(__dirname + "/node_modules/jquery/dist/jquery.min.js")
);

app.use(
  "/js-cookie/js.cookie.js",
  express.static(__dirname + "/node_modules/js-cookie/src/js.cookie.js")
);
