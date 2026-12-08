// GachaAnim — client-side layered Project SEKAI 3D pull renderer with synced audio, mute, and pause.
// Composites hardware-decoded H.264 intro_<outcome>.mp4 -> reveal_base_<outcome>.mp4 +
// up to 3 H.264 premultiplied-RGB + Alpha orb atlases (assets/orbs_r{2,3,4}.mp4) via WebGL,
// paired with synced 3rd-anniversary gacha BGM + SE tracks (assets/audio_{normal,rainbow}.m4a).

const OUTCOME_LABELS = {
  auto: "Auto (by pull)",
  r04: "4★ Rainbow",
  r03_r04: "3★→4★ Flip",
  r03: "3★ Gold",
  r02: "2★ Blue",
};

const OUTCOME_KEYS = ["r04", "r03_r04", "r03", "r02"];
const RARITY_KEYS = [2, 3, 4];
const TOTAL_DURATION = 19.4;

const dom = {
  canvas: document.getElementById("stageCanvas"),
  stageFrame: document.querySelector(".stage-frame"),
  overlayPrompt: document.getElementById("overlayPrompt"),
  playCenterBtn: document.getElementById("playCenterBtn"),
  playCenterText: document.getElementById("playCenterText"),
  hudPhase: document.getElementById("hudPhase"),
  outcomeSelect: document.getElementById("outcomeSelect"),
  slotsGrid: document.getElementById("slotsGrid"),
  playBtn: document.getElementById("playBtn"),
  pauseBtn: document.getElementById("pauseBtn"),
  skipBtn: document.getElementById("skipBtn"),
  rollBtn: document.getElementById("rollBtn"),
  navRollBtn: document.getElementById("navRollBtn"),
  muteBtn: document.getElementById("muteBtn"),
  muteIconOn: document.getElementById("muteIconOn"),
  muteIconOff: document.getElementById("muteIconOff"),
  muteBtnText: document.getElementById("muteBtnText"),
  recordBtn: document.getElementById("recordBtn"),
  timelineSplitMark: document.getElementById("timelineSplitMark"),
  timelineFill: document.getElementById("timelineFill"),
  timeReadout: document.getElementById("timeReadout"),
};

// ---------------------------------------------------------------------------
// WebGL GPU compositor (premultiplied-alpha RGB+Alpha packed H.264 atlases)
// ---------------------------------------------------------------------------

const VERT_SRC = `
attribute vec2 a_pos;
uniform vec2 u_res;
uniform vec4 u_dst;
uniform vec4 u_uv;
varying vec2 v_uv;
void main() {
  vec2 px = u_dst.xy + a_pos * u_dst.zw;
  vec2 clip = (px / u_res) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = u_uv.xy + a_pos * u_uv.zw;
}
`;

const BASE_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = vec4(texture2D(u_tex, v_uv).rgb, 1.0);
}
`;

const ATLAS_FRAG_SRC = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  float a = texture2D(u_tex, vec2(v_uv.x + 0.5, v_uv.y)).g;
  if (a <= 0.006) discard;
  vec3 rgb = texture2D(u_tex, v_uv).rgb;
  gl_FragColor = vec4(rgb, a);
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "Shader compile error";
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "Program link error";
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function createVideoTexture(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

class StageCompositor {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = null;
    this.quadBuf = null;
    this.baseProg = null;
    this.atlasProg = null;
    this.baseLoc = null;
    this.atlasLoc = null;
    this.baseTex = null;
    this.atlasTextures = new Map(); // rarity -> WebGLTexture
    this.contextLost = false;
    this.initGL();

    canvas.addEventListener("webglcontextlost", (ev) => {
      ev.preventDefault();
      this.contextLost = true;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      this.initGL();
    });
  }

  initGL() {
    const opts = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    };
    const gl = this.canvas.getContext("webgl", opts) || this.canvas.getContext("experimental-webgl", opts);
    if (!gl) {
      throw new Error("WebGL is not available in this browser.");
    }
    this.gl = gl;

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const verts = new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]);
    this.quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    this.baseProg = linkProgram(gl, VERT_SRC, BASE_FRAG_SRC);
    this.atlasProg = linkProgram(gl, VERT_SRC, ATLAS_FRAG_SRC);

    this.baseLoc = {
      pos: gl.getAttribLocation(this.baseProg, "a_pos"),
      res: gl.getUniformLocation(this.baseProg, "u_res"),
      dst: gl.getUniformLocation(this.baseProg, "u_dst"),
      uv: gl.getUniformLocation(this.baseProg, "u_uv"),
      tex: gl.getUniformLocation(this.baseProg, "u_tex"),
    };
    this.atlasLoc = {
      pos: gl.getAttribLocation(this.atlasProg, "a_pos"),
      res: gl.getUniformLocation(this.atlasProg, "u_res"),
      dst: gl.getUniformLocation(this.atlasProg, "u_dst"),
      uv: gl.getUniformLocation(this.atlasProg, "u_uv"),
      tex: gl.getUniformLocation(this.atlasProg, "u_tex"),
    };

    this.baseTex = createVideoTexture(gl);
    this.atlasTextures.clear();
    for (const r of RARITY_KEYS) {
      this.atlasTextures.set(r, createVideoTexture(gl));
    }
  }

  clear() {
    if (this.contextLost || !this.gl) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(5 / 255, 7 / 255, 12 / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  uploadVideoTexture(tex, video) {
    if (this.contextLost || !this.gl) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
  }

  drawBaseVideo(video, { upload = true } = {}) {
    if (this.contextLost || !this.gl) return;
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.baseTex);
    if (upload && video && video.readyState >= 2 && video.videoWidth > 0) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    }

    gl.useProgram(this.baseProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(this.baseLoc.pos);
    gl.vertexAttribPointer(this.baseLoc.pos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform2f(this.baseLoc.res, w, h);
    gl.uniform4f(this.baseLoc.dst, 0, 0, w, h);
    gl.uniform4f(this.baseLoc.uv, 0, 0, 1, 1);
    gl.uniform1i(this.baseLoc.tex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  beginAtlasPass() {
    if (this.contextLost || !this.gl) return;
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.atlasProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(this.atlasLoc.pos);
    gl.vertexAttribPointer(this.atlasLoc.pos, 2, gl.FLOAT, false, 0, 0);
    gl.uniform2f(this.atlasLoc.res, w, h);
    gl.uniform1i(this.atlasLoc.tex, 0);
  }

  drawAtlasQuad(rarity, dx, dy, dw, dh, ax, ay, tw, th, atlasW, atlasH) {
    if (this.contextLost || !this.gl) return;
    const tex = this.atlasTextures.get(rarity);
    if (!tex) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);

    // Half-texel inset keeps linear sampling strictly inside [ax..ax+tw, ay..ay+th]
    const insetX = tw > 2 ? 0.5 : 0;
    const insetY = th > 2 ? 0.5 : 0;
    const u0 = (ax + insetX) / atlasW;
    const v0 = (ay + insetY) / atlasH;
    const uw = (tw - insetX * 2) / atlasW;
    const vh = (th - insetY * 2) / atlasH;

    gl.uniform4f(this.atlasLoc.dst, dx, dy, dw, dh);
    gl.uniform4f(this.atlasLoc.uv, u0, v0, uw, vh);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}

const compositor = new StageCompositor(dom.canvas);

// ---------------------------------------------------------------------------
// Hardware-decoded video pool (5 videos total, mounted IN-VIEWPORT behind canvas)
// ---------------------------------------------------------------------------

// In-memory Blob URL cache so every MP4 downloads completely once and plays from RAM.
const blobUrlCache = new Map(); // url -> Promise<string>

// Mount pooled <video> elements inside .stage-frame behind the opaque canvas so Chromium,
// Android Chrome, and iOS Safari keep them in-viewport and never throttle video decoding.
const mediaPoolHost = document.createElement("div");
mediaPoolHost.className = "media-pool-host";
mediaPoolHost.setAttribute("aria-hidden", "true");
(dom.stageFrame || document.body).prepend(mediaPoolHost);

function createPooledVideo() {
  const v = document.createElement("video");
  v.muted = true;
  v.defaultMuted = true;
  v.playsInline = true;
  v.setAttribute("muted", "");
  v.setAttribute("playsinline", "");
  v.setAttribute("webkit-playsinline", "");
  v.preload = "auto";
  v.crossOrigin = "anonymous";
  mediaPoolHost.appendChild(v);
  return v;
}

function createPooledAudio() {
  const a = document.createElement("audio");
  a.preload = "auto";
  a.crossOrigin = "anonymous";
  mediaPoolHost.appendChild(a);
  return a;
}

// Persistent pool of 5 blessed <video> elements + 1 synced <audio> element.
// During reveal only 2 to 4 hardware H.264 streams decode simultaneously.
const mediaPool = {
  intro: createPooledVideo(),
  reveal: createPooledVideo(),
  atlases: {
    2: createPooledVideo(),
    3: createPooledVideo(),
    4: createPooledVideo(),
  },
  audio: createPooledAudio(),
  audioCtx: null,
  audioSource: null,
  audioDest: null,
  unlocked: false,
};

function allPooledVideos() {
  return [mediaPool.intro, mediaPool.reveal, mediaPool.atlases[2], mediaPool.atlases[3], mediaPool.atlases[4]];
}

const state = {
  assetsBase: ".",
  videoSubdir: "assets",
  manifest: null,
  availableOutcomes: [],
  availableSlotRarities: Array.from({ length: 10 }, () => []),
  outcomeMode: "auto", // auto | r02 | r03 | r04 | r03_r04
  resolvedOutcome: "r04",
  pull: [4, 2, 2, 2, 2, 3, 2, 2, 2, 2],
  phase: "idle", // idle | loading | intro | reveal | done
  paused: false,
  muted: (() => {
    try {
      return localStorage.getItem("gacha_anim_muted") === "1";
    } catch {
      return false;
    }
  })(),
  hasAudio: false,
  rafId: 0,
  runToken: 0,
  activeAtlases: new Map(), // rarity -> atlas playback state
  recorder: null,
  recordedChunks: [],
  currentTickFn: null,
};

function joinUrl(base, rel) {
  const b = base.replace(/\/+$/, "");
  const r = rel.replace(/^\/+/, "");
  return b ? `${b}/${r}` : r;
}

async function headOk(url) {
  try {
    const res = await fetch(url, { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}

async function detectAssetsBase() {
  const param = new URLSearchParams(window.location.search).get("assets");
  const candidates = param ? [param] : [".", ".."];
  for (const base of candidates) {
    try {
      const res = await fetch(joinUrl(base, "orb_manifest.json"));
      if (res.ok) {
        const manifest = await res.json();
        return { base, manifest };
      }
    } catch {
      // try next
    }
  }
  throw new Error("Could not load orb_manifest.json.");
}

function parseAvailableRarities(manifest) {
  if (manifest.version === 2 && manifest.atlases) {
    const rarities = Object.keys(manifest.atlases)
      .map(Number)
      .filter((r) => r === 2 || r === 3 || r === 4)
      .sort((a, b) => a - b);
    return Array.from({ length: 10 }, () => [...rarities]);
  }
  throw new Error("Unsupported orb_manifest.json format (expected v2 atlas manifest).");
}

function outcomeAudioUrl(outcome) {
  const key = outcome === "r04" || outcome === "r03_r04" ? "rainbow" : "normal";
  const rel = state.videoSubdir ? `${state.videoSubdir}/audio_${key}.m4a` : `audio_${key}.m4a`;
  return joinUrl(state.assetsBase, rel);
}

function applyMuteUi() {
  mediaPool.audio.muted = state.muted;
  if (dom.muteBtn) {
    dom.muteBtn.setAttribute("aria-pressed", state.muted ? "true" : "false");
    dom.muteBtn.classList.toggle("btn--muted", state.muted);
  }
  if (dom.muteIconOn) {
    dom.muteIconOn.toggleAttribute("hidden", state.muted);
    dom.muteIconOn.style.display = state.muted ? "none" : "";
  }
  if (dom.muteIconOff) {
    dom.muteIconOff.toggleAttribute("hidden", !state.muted);
    dom.muteIconOff.style.display = state.muted ? "" : "none";
  }
  if (dom.muteBtnText) dom.muteBtnText.textContent = state.muted ? "Muted" : "Sound";
}

function toggleMute() {
  state.muted = !state.muted;
  try {
    localStorage.setItem("gacha_anim_muted", state.muted ? "1" : "0");
  } catch {
    // ignore
  }
  applyMuteUi();
}

function updatePauseUi() {
  if (!dom.pauseBtn) return;
  const active = state.phase === "intro" || state.phase === "reveal";
  dom.pauseBtn.disabled = !active;
  dom.pauseBtn.textContent = state.paused ? "Resume" : "Pause";
  dom.pauseBtn.classList.toggle("btn--paused", active && state.paused);
}

function ensureAudioGraphForRecording() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!mediaPool.audioCtx) {
      mediaPool.audioCtx = new AudioCtx();
      mediaPool.audioSource = mediaPool.audioCtx.createMediaElementSource(mediaPool.audio);
      mediaPool.audioDest = mediaPool.audioCtx.createMediaStreamDestination();
      mediaPool.audioSource.connect(mediaPool.audioCtx.destination);
      mediaPool.audioSource.connect(mediaPool.audioDest);
    }
    if (mediaPool.audioCtx.state === "suspended") {
      mediaPool.audioCtx.resume().catch(() => {});
    }
    return mediaPool.audioDest.stream;
  } catch {
    return null;
  }
}

function togglePause() {
  if (state.phase !== "intro" && state.phase !== "reveal") return;
  state.paused = !state.paused;

  if (state.paused) {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    try {
      if (state.phase === "intro") mediaPool.intro.pause();
      if (state.phase === "reveal") {
        mediaPool.reveal.pause();
        for (const a of state.activeAtlases.values()) a.video.pause();
      }
      mediaPool.audio.pause();
      if (state.recorder && state.recorder.state === "recording") {
        state.recorder.pause();
      }
    } catch {
      // ignore
    }
    dom.hudPhase.hidden = false;
    dom.hudPhase.textContent = `${OUTCOME_LABELS[state.resolvedOutcome] || state.resolvedOutcome} · Paused`;
  } else {
    if (mediaPool.audioCtx && mediaPool.audioCtx.state === "suspended") {
      mediaPool.audioCtx.resume().catch(() => {});
    }
    try {
      if (state.phase === "intro") {
        mediaPool.intro.play().catch(() => {});
        if (state.hasAudio) {
          mediaPool.audio.currentTime = Math.min(mediaPool.audio.duration || 0, mediaPool.intro.currentTime);
          mediaPool.audio.play().catch(() => {});
        }
        dom.hudPhase.textContent = `${OUTCOME_LABELS[state.resolvedOutcome] || state.resolvedOutcome} · Intro`;
      } else if (state.phase === "reveal") {
        const orbStart = Number(state.manifest?.orbStart ?? 14.2);
        mediaPool.reveal.play().catch(() => {});
        for (const a of state.activeAtlases.values()) a.video.play().catch(() => {});
        if (state.hasAudio) {
          mediaPool.audio.currentTime = Math.min(mediaPool.audio.duration || 0, orbStart + mediaPool.reveal.currentTime);
          mediaPool.audio.play().catch(() => {});
        }
        dom.hudPhase.textContent = `${OUTCOME_LABELS[state.resolvedOutcome] || state.resolvedOutcome} · Reveal`;
      }
      if (state.recorder && state.recorder.state === "paused") {
        state.recorder.resume();
      }
    } catch {
      // ignore
    }
    if (state.currentTickFn && !state.rafId) {
      state.rafId = requestAnimationFrame(state.currentTickFn);
    }
  }
  updatePauseUi();
}

function outcomeVideoUrl(kind, key) {
  const rel = state.videoSubdir ? `${state.videoSubdir}/${kind}_${key}.mp4` : `${kind}_${key}.mp4`;
  return joinUrl(state.assetsBase, rel);
}

async function detectOutcomes(base) {
  for (const subdir of ["assets", ""]) {
    const found = [];
    await Promise.all(
      OUTCOME_KEYS.map(async (key) => {
        const prefix = subdir ? `${subdir}/` : "";
        const [hasIntro, hasReveal] = await Promise.all([
          headOk(joinUrl(base, `${prefix}intro_${key}.mp4`)),
          headOk(joinUrl(base, `${prefix}reveal_base_${key}.mp4`)),
        ]);
        if (hasIntro && hasReveal) found.push(key);
      })
    );
    if (found.length > 0) {
      state.videoSubdir = subdir;
      return OUTCOME_KEYS.filter((k) => found.includes(k));
    }
  }
  return [];
}

function resolveOutcomeForPull(pull, allowFlip = false) {
  if (state.outcomeMode !== "auto" && state.availableOutcomes.includes(state.outcomeMode)) {
    return state.outcomeMode;
  }
  const top = Math.max(...pull);
  if (top >= 4) {
    if (allowFlip && state.availableOutcomes.includes("r03_r04") && Math.random() < 0.35) {
      return "r03_r04";
    }
    if (state.availableOutcomes.includes("r04")) return "r04";
  }
  if (top === 3 && state.availableOutcomes.includes("r03")) return "r03";
  if (state.availableOutcomes.includes("r02")) return "r02";
  return state.availableOutcomes[0] || "r04";
}

function fetchBlobUrl(url) {
  let pending = blobUrlCache.get(url);
  if (!pending) {
    pending = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return res.blob();
      })
      .then((blob) => URL.createObjectURL(blob))
      .catch((err) => {
        blobUrlCache.delete(url);
        throw err;
      });
    blobUrlCache.set(url, pending);
  }
  return pending;
}

// Synchronously touch all 5 pooled <video> elements inside a user gesture so mobile Safari/Chrome
// preserve playback permission across the 14.2 s intro -> reveal handoff.
function unlockMediaPoolSync() {
  if (mediaPool.unlocked) return;
  mediaPool.unlocked = true;
  for (const v of allPooledVideos()) {
    try {
      v.muted = true;
      const p = v.play();
      if (p && typeof p.then === "function") {
        p.then(() => v.pause()).catch(() => {});
      }
    } catch {
      // ignore empty-src play errors; interaction touch still registers on WebKit/Blink
    }
  }
  try {
    mediaPool.audio.muted = state.muted;
    const ap = mediaPool.audio.play();
    if (ap && typeof ap.then === "function") {
      ap.then(() => mediaPool.audio.pause()).catch(() => {});
    }
  } catch {
    // ignore empty-src play errors
  }
}

function loadPooledVideo(video, blobUrl, { waitThrough = true } = {}) {
  return new Promise((resolve, reject) => {
    const targetReady = waitThrough ? 3 : 2;
    const sameSrc = video.dataset.blobSrc === blobUrl;

    if (sameSrc && video.readyState >= targetReady) {
      video.pause();
      video.playbackRate = 1;
      resolve();
      return;
    }

    let settled = false;
    let fallbackTimer = 0;

    const cleanup = () => {
      clearTimeout(fallbackTimer);
      video.removeEventListener("canplaythrough", onReady);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("loadeddata", onLoadedData);
      video.removeEventListener("error", onErr);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      video.pause();
      video.playbackRate = 1;
      resolve();
    };

    const onReady = () => done();
    const onCanPlay = () => {
      if (!waitThrough || video.readyState >= 3) done();
    };
    const onLoadedData = () => {
      if (!waitThrough) {
        done();
        return;
      }
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(done, 450);
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Failed to decode ${blobUrl}`));
    };

    video.addEventListener("canplaythrough", onReady);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("loadeddata", onLoadedData);
    video.addEventListener("error", onErr);

    if (!sameSrc) {
      video.pause();
      video.dataset.blobSrc = blobUrl;
      video.src = blobUrl;
      video.load();
    } else if (video.readyState === 0) {
      video.load();
    } else if (video.readyState >= 2) {
      onLoadedData();
    }
  });
}

function seekVideoZero(video) {
  return new Promise((resolve) => {
    if (video.readyState < 1) {
      resolve();
      return;
    }
    if (Math.abs(video.currentTime) < 0.004 && !video.seeking) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener("seeked", finish);
      resolve();
    };
    const timer = setTimeout(finish, 300);
    video.addEventListener("seeked", finish, { once: true });
    try {
      video.currentTime = 0;
    } catch {
      finish();
    }
  });
}

function cancelAtlasFrameCallbacks() {
  for (const a of state.activeAtlases.values()) {
    if (a.rvfcId && typeof a.video.cancelVideoFrameCallback === "function") {
      try {
        a.video.cancelVideoFrameCallback(a.rvfcId);
      } catch {
        // ignore
      }
      a.rvfcId = 0;
    }
  }
}

function stopCurrentPlayback() {
  state.runToken++;
  state.paused = false;
  state.currentTickFn = null;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
  cancelAtlasFrameCallbacks();

  if (state.recorder && state.recorder.state !== "inactive") {
    try {
      state.recorder.stop();
    } catch {
      // ignore
    }
  }
  state.recorder = null;
  dom.recordBtn.classList.remove("btn--recording");
  dom.recordBtn.textContent = "Save WebM";

  for (const v of allPooledVideos()) {
    try {
      v.pause();
      v.playbackRate = 1;
    } catch {
      // ignore
    }
  }
  try {
    mediaPool.audio.pause();
    mediaPool.audio.playbackRate = 1;
  } catch {
    // ignore
  }
  state.activeAtlases.clear();
  dom.hudPhase.hidden = true;
  updatePauseUi();
}

function updateTimeUi(t, total) {
  const clamped = Math.max(0, Math.min(total, t));
  const pct = total > 0 ? (clamped / total) * 100 : 0;
  dom.timelineFill.style.width = `${pct.toFixed(2)}%`;
  dom.timeReadout.textContent = `${clamped.toFixed(1).padStart(4, "0")} / ${total.toFixed(1)} s`;
}

function renderSlots() {
  dom.slotsGrid.innerHTML = "";
  for (let i = 0; i < 10; i++) {
    const avail = state.availableSlotRarities[i];
    const r = state.pull[i];
    const canCycle = avail.length > 1;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slot-btn";
    btn.dataset.rarity = String(r);
    btn.disabled = !canCycle;
    btn.setAttribute("aria-label", `Slot ${i + 1}, ${r} star`);
    btn.innerHTML = `<span class="slot-btn__idx">${String(i + 1).padStart(2, "0")}</span><span class="slot-btn__star">${r}&#9733;</span>`;
    if (canCycle) {
      btn.addEventListener("click", () => {
        const idx = avail.indexOf(state.pull[i]);
        state.pull[i] = avail[(idx + 1) % avail.length];
        state.resolvedOutcome = resolveOutcomeForPull(state.pull, false);
        renderSlots();
      });
    }
    dom.slotsGrid.appendChild(btn);
  }
}

function rollRandomPull() {
  // Project SEKAI standard 10-pull rates: 3% 4*, 8.5% 3*, 88.5% 2*, guaranteed 3*+ on slot 10.
  const next = [];
  for (let i = 0; i < 10; i++) {
    const avail = state.availableSlotRarities[i];
    if (avail.length <= 1) {
      next.push(avail[0] || 2);
      continue;
    }
    const p = Math.random();
    let want = p < 0.03 ? 4 : p < 0.115 ? 3 : 2;
    if (!avail.includes(want)) {
      want = avail[Math.floor(Math.random() * avail.length)];
    }
    next.push(want);
  }
  if (!next.some((r) => r >= 3)) {
    const slot9Avail = state.availableSlotRarities[9];
    if (slot9Avail.includes(3)) {
      next[9] = 3;
    } else if (slot9Avail.includes(4)) {
      next[9] = 4;
    }
  }
  state.pull = next;
  state.resolvedOutcome = resolveOutcomeForPull(state.pull, true);
  renderSlots();
}

function setButtonsForPlayback(active) {
  dom.skipBtn.disabled = !active;
  dom.playBtn.textContent = active ? "Replay pull" : "Play pull";
  updatePauseUi();
}

function startRecordingCapture() {
  if (typeof MediaRecorder === "undefined" || !dom.canvas.captureStream) {
    return null;
  }
  const fps = Number(state.manifest?.fps || 60);
  const canvasStream = dom.canvas.captureStream(fps);
  const tracks = [...canvasStream.getVideoTracks()];
  if (state.hasAudio && !state.muted) {
    const audioStream = ensureAudioGraphForRecording();
    if (audioStream) {
      tracks.push(...audioStream.getAudioTracks());
    }
  }
  const stream = new MediaStream(tracks);
  const mime =
    ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((m) =>
      MediaRecorder.isTypeSupported(m)
    ) || "";
  const rec = new MediaRecorder(
    stream,
    mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : undefined
  );
  state.recordedChunks = [];
  rec.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) state.recordedChunks.push(ev.data);
  };
  rec.onstop = () => {
    if (state.recordedChunks.length === 0) return;
    const blob = new Blob(state.recordedChunks, { type: mime || "video/webm" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gacha_${state.resolvedOutcome}_${state.pull.join("")}.webm`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  rec.start(250);
  state.recorder = rec;
  dom.recordBtn.classList.add("btn--recording");
  dom.recordBtn.textContent = "Recording…";
  return rec;
}

async function drawStillPreview() {
  if (!state.manifest) return;
  try {
    const preview = createPooledVideo();
    const url = outcomeVideoUrl("reveal_base", state.resolvedOutcome);
    const blobUrl = await fetchBlobUrl(url);
    await loadPooledVideo(preview, blobUrl, { waitThrough: false });
    preview.currentTime = 3.2;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 600);
      preview.addEventListener(
        "seeked",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
    });
    if (state.phase === "idle" && preview.videoWidth > 0) {
      compositor.drawBaseVideo(preview, { upload: true });
    }
    preview.removeAttribute("src");
    preview.load();
    preview.remove();
  } catch {
    if (state.phase === "idle") {
      compositor.clear();
    }
  }
}

async function startPlayback({ startAtReveal = false, record = false } = {}) {
  if (!state.manifest) return;
  unlockMediaPoolSync();
  stopCurrentPlayback();
  const token = state.runToken;

  const outcome =
    state.outcomeMode === "auto"
      ? state.resolvedOutcome || resolveOutcomeForPull(state.pull, false)
      : state.outcomeMode;
  state.resolvedOutcome = outcome;

  state.phase = "loading";
  dom.overlayPrompt.classList.remove("hidden");
  dom.playCenterBtn.disabled = true;
  setButtonsForPlayback(false);

  const manifest = state.manifest;
  const orbStart = Number(manifest.orbStart ?? 14.2);
  const fps = Number(manifest.fps || 60);
  const frameCount = Number(manifest.frameCount || 311);
  const atlasW = Number(manifest.atlasWidth || 1920);
  const atlasH = Number(manifest.atlasHeight || 1080);
  const slotLayout = Array.from({ length: 10 }, (_, s) => manifest.slots[String(s)]);

  const introUrl = outcomeVideoUrl("intro", outcome);
  const revealUrl = outcomeVideoUrl("reveal_base", outcome);
  const audioUrl = outcomeAudioUrl(outcome);

  // Only load the unique rarity atlases actually present in this 10-pull (1 to 3 H.264 streams).
  const neededRarities = [...new Set(state.pull)].sort((a, b) => a - b);
  const atlasSpecs = neededRarities.map((rarity) => {
    const entry = manifest.atlases[String(rarity)];
    if (!entry) throw new Error(`Missing orb atlas for rarity ${rarity}`);
    return {
      rarity,
      url: joinUrl(state.assetsBase, entry.file),
      tracks: Array.from({ length: 10 }, (_, s) => entry.tracks[String(s)]),
      video: mediaPool.atlases[rarity],
    };
  });

  const urlsToFetch = startAtReveal
    ? [revealUrl, ...atlasSpecs.map((a) => a.url)]
    : [introUrl, revealUrl, ...atlasSpecs.map((a) => a.url)];

  let loadedCount = 0;
  const totalCount = urlsToFetch.length;
  dom.playCenterText.textContent = `Loading assets (0/${totalCount})…`;

  const audioFetchPromise = fetchBlobUrl(audioUrl).catch(() => null);

  let fetched;
  try {
    fetched = await Promise.all(
      urlsToFetch.map((u) =>
        fetchBlobUrl(u).then((blobUrl) => {
          loadedCount++;
          if (token === state.runToken) {
            dom.playCenterText.textContent = `Loading assets (${loadedCount}/${totalCount})…`;
          }
          return [u, blobUrl];
        })
      )
    );
  } catch {
    if (token !== state.runToken) return;
    state.phase = "idle";
    dom.playCenterBtn.disabled = false;
    dom.playCenterText.textContent = "Retry pull";
    return;
  }

  const audioBlobUrl = await audioFetchPromise;
  if (token !== state.runToken) return;
  const blobByUrl = new Map(fetched);

  dom.playCenterText.textContent = "Preparing decoders…";

  const intro = mediaPool.intro;
  const reveal = mediaPool.reveal;
  const audio = mediaPool.audio;
  state.hasAudio = Boolean(audioBlobUrl);

  // Build per-rarity atlas state with exact requestVideoFrameCallback mediaTime tracking.
  const activeAtlases = new Map();
  for (const spec of atlasSpecs) {
    activeAtlases.set(spec.rarity, {
      rarity: spec.rarity,
      video: spec.video,
      tracks: spec.tracks,
      hasPresented: false,
      presentedTime: 0,
      uploadedTime: -1,
      uploadedFrameIdx: 0,
      hasTexture: false,
      lastSeekAt: 0,
      lastKickAt: 0,
      rvfcId: 0,
    });
  }
  state.activeAtlases = activeAtlases;

  // Bind requestVideoFrameCallback on each active atlas video so track coordinates ALWAYS match
  // the exact decoded video frame currently presented in the GPU texture (zero frame-slip jitter).
  function watchAtlasFrames(atlasState) {
    const v = atlasState.video;
    if (typeof v.requestVideoFrameCallback !== "function") return;
    const onFrame = (_now, metadata) => {
      if (token !== state.runToken) return;
      atlasState.presentedTime = metadata.mediaTime;
      atlasState.hasPresented = true;
      atlasState.rvfcId = v.requestVideoFrameCallback(onFrame);
    };
    atlasState.rvfcId = v.requestVideoFrameCallback(onFrame);
  }

  try {
    const decodeJobs = [
      loadPooledVideo(reveal, blobByUrl.get(revealUrl), { waitThrough: true }),
      ...atlasSpecs.map((a) => loadPooledVideo(a.video, blobByUrl.get(a.url), { waitThrough: true })),
    ];
    if (!startAtReveal) {
      decodeJobs.unshift(loadPooledVideo(intro, blobByUrl.get(introUrl), { waitThrough: true }));
    }
    if (audioBlobUrl) {
      decodeJobs.push(loadPooledVideo(audio, audioBlobUrl, { waitThrough: false }).catch(() => {}));
    }
    await Promise.all(decodeJobs);
    await Promise.all([
      !startAtReveal ? seekVideoZero(intro) : Promise.resolve(),
      seekVideoZero(reveal),
      ...atlasSpecs.map((a) => seekVideoZero(a.video)),
    ]);
    if (state.hasAudio) {
      try {
        audio.muted = state.muted;
        audio.currentTime = startAtReveal ? orbStart : 0;
      } catch {
        // ignore
      }
    }
  } catch {
    if (token !== state.runToken) return;
    state.phase = "idle";
    dom.playCenterBtn.disabled = false;
    dom.playCenterText.textContent = "Retry pull";
    return;
  }

  if (token !== state.runToken) return;

  const introDur = !startAtReveal && intro.duration ? intro.duration : orbStart;
  const revealDur = reveal.duration || 5.2;
  const totalDur = introDur + revealDur;
  dom.timelineSplitMark.style.left = `${((orbStart / totalDur) * 100).toFixed(2)}%`;

  dom.overlayPrompt.classList.add("hidden");
  dom.playCenterBtn.disabled = false;
  dom.playCenterText.textContent = "Replay pull";
  setButtonsForPlayback(true);

  if (record) {
    startRecordingCapture();
  }

  let revealStarted = false;
  let lastIntroTime = -1;
  let lastRevealTime = -1;

  async function enterReveal() {
    if (revealStarted || token !== state.runToken) return;
    revealStarted = true;
    state.phase = "reveal";
    dom.hudPhase.hidden = false;
    dom.hudPhase.textContent = `${OUTCOME_LABELS[outcome] || outcome} · Reveal`;
    dom.skipBtn.disabled = true;

    try {
      intro.pause();
    } catch {
      // ignore
    }

    lastRevealTime = -1;
    for (const a of activeAtlases.values()) {
      a.hasPresented = false;
      a.presentedTime = 0;
      a.uploadedTime = -1;
      a.uploadedFrameIdx = 0;
      a.hasTexture = false;
      a.video.playbackRate = 1;
      watchAtlasFrames(a);
    }

    // Start reveal base + 1..3 RAM-cached hardware H.264 atlases simultaneously.
    const startJobs = [
      reveal.play().catch(() => {}),
      ...[...activeAtlases.values()].map((a) => a.video.play().catch(() => {})),
    ];
    if (state.hasAudio) {
      if (Math.abs(audio.currentTime - orbStart) > 0.25 || audio.paused) {
        try {
          audio.currentTime = orbStart;
        } catch {
          // ignore
        }
        startJobs.push(audio.play().catch(() => {}));
      }
    }
    await Promise.all(startJobs);
    updatePauseUi();
  }

  function finishPlayback() {
    if (token !== state.runToken) return;
    cancelAtlasFrameCallbacks();
    state.phase = "done";
    state.paused = false;
    state.currentTickFn = null;
    try {
      audio.pause();
    } catch {
      // ignore
    }
    updateTimeUi(totalDur, totalDur);
    dom.hudPhase.hidden = true;
    setButtonsForPlayback(false);
    dom.overlayPrompt.classList.remove("hidden");
    dom.playCenterText.textContent = "Replay pull";
    if (state.recorder && state.recorder.state !== "inactive") {
      try {
        state.recorder.stop();
      } catch {
        // ignore
      }
      state.recorder = null;
      dom.recordBtn.classList.remove("btn--recording");
      dom.recordBtn.textContent = "Save WebM";
    }
  }

  function drawTick(now) {
    if (token !== state.runToken || state.paused) return;

    if (state.phase === "intro") {
      if (intro.readyState >= 2 && intro.videoWidth > 0) {
        const t = intro.currentTime;
        compositor.drawBaseVideo(intro, { upload: t !== lastIntroTime });
        lastIntroTime = t;
      }
      if (state.hasAudio && !audio.paused && !audio.ended) {
        const drift = intro.currentTime - audio.currentTime;
        if (Math.abs(drift) > 0.22) {
          try {
            audio.currentTime = intro.currentTime;
          } catch {
            // ignore
          }
        }
      }
      updateTimeUi(intro.currentTime, totalDur);
      if (intro.ended || (intro.duration && intro.currentTime >= intro.duration - 0.015)) {
        enterReveal();
      }
    } else if (state.phase === "reveal") {
      const revealReady = reveal.readyState >= 2 && reveal.videoWidth > 0;
      const refTime = reveal.currentTime;
      if (revealReady) {
        compositor.drawBaseVideo(reveal, { upload: refTime !== lastRevealTime });
        lastRevealTime = refTime;
      } else {
        compositor.drawBaseVideo(reveal, { upload: false });
      }

      // Sync and upload each active rarity atlas (1..3 textures max, only when frame advances).
      for (const a of activeAtlases.values()) {
        const v = a.video;

        if (v.paused && !v.ended && now - a.lastKickAt > 250) {
          a.lastKickAt = now;
          v.play().catch(() => {});
        }

        if (!v.ended && !v.seeking) {
          const drift = refTime - v.currentTime;
          const absDrift = Math.abs(drift);
          if (absDrift > 0.30 && now - a.lastSeekAt > 600) {
            a.lastSeekAt = now;
            v.playbackRate = 1;
            try {
              v.currentTime = Math.min(v.duration || refTime, refTime);
            } catch {
              // ignore
            }
          } else if (absDrift > 0.04) {
            v.playbackRate = drift > 0 ? 1.07 : 0.93;
          } else if (v.playbackRate !== 1) {
            v.playbackRate = 1;
          }
        }

        if (v.readyState >= 2 && !v.seeking && v.videoWidth > 0) {
          const frameTime = a.hasPresented ? a.presentedTime : v.currentTime;
          if (!a.hasTexture || frameTime !== a.uploadedTime) {
            compositor.uploadVideoTexture(compositor.atlasTextures.get(a.rarity), v);
            a.uploadedTime = frameTime;
            a.uploadedFrameIdx = Math.min(frameCount - 1, Math.max(0, Math.round(frameTime * fps)));
            a.hasTexture = true;
          }
        }
      }

      // Composite all 10 orb slots in strict 0..9 order using each atlas's frame-locked track.
      compositor.beginAtlasPass();
      for (let slot = 0; slot < 10; slot++) {
        const rarity = state.pull[slot];
        const a = activeAtlases.get(rarity);
        if (!a || !a.hasTexture) continue;
        const track = a.tracks[slot];
        const base = a.uploadedFrameIdx * 6;
        const dw = track[base + 2];
        const dh = track[base + 3];
        const tw = track[base + 4];
        const th = track[base + 5];
        if (dw <= 0 || dh <= 0 || tw <= 0 || th <= 0) continue;
        const dx = track[base];
        const dy = track[base + 1];
        const sl = slotLayout[slot];
        compositor.drawAtlasQuad(rarity, dx, dy, dw, dh, sl.ax, sl.ay, tw, th, atlasW, atlasH);
      }

      updateTimeUi(orbStart + refTime, totalDur);
      if (reveal.ended) {
        finishPlayback();
        return;
      }
    }

    state.rafId = requestAnimationFrame(drawTick);
  }

  state.currentTickFn = drawTick;
  if (startAtReveal) {
    await enterReveal();
  } else {
    state.phase = "intro";
    dom.hudPhase.hidden = false;
    dom.hudPhase.textContent = `${OUTCOME_LABELS[outcome] || outcome} · Intro`;
    updatePauseUi();
    await Promise.all([
      intro.play().catch(() => {}),
      state.hasAudio ? audio.play().catch(() => {}) : Promise.resolve(),
    ]);
  }

  if (!state.paused) {
    state.rafId = requestAnimationFrame(drawTick);
  }
}

async function init() {
  compositor.clear();

  try {
    const { base, manifest } = await detectAssetsBase();
    state.assetsBase = base;
    state.manifest = manifest;
    dom.canvas.width = Number(manifest.width || 1280);
    dom.canvas.height = Number(manifest.height || 720);

    state.availableSlotRarities = parseAvailableRarities(manifest);
    state.availableOutcomes = await detectOutcomes(base);
    if (state.availableOutcomes.length === 0) {
      throw new Error("No outcome base videos found.");
    }

    state.pull = state.availableSlotRarities.map((avail, i) => {
      const def = state.pull[i];
      return avail.includes(def) ? def : avail[0] || 2;
    });
    state.resolvedOutcome = resolveOutcomeForPull(state.pull, false);

    dom.outcomeSelect.innerHTML = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    autoOpt.textContent = OUTCOME_LABELS.auto;
    dom.outcomeSelect.appendChild(autoOpt);
    for (const key of state.availableOutcomes) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = OUTCOME_LABELS[key] || key;
      dom.outcomeSelect.appendChild(opt);
    }
    dom.outcomeSelect.value = "auto";

    renderSlots();
    updateTimeUi(0, TOTAL_DURATION);

    const anyEditable = state.availableSlotRarities.some((a) => a.length > 1);
    dom.playBtn.disabled = false;
    dom.playCenterBtn.disabled = false;
    dom.rollBtn.disabled = !anyEditable;
    dom.navRollBtn.disabled = !anyEditable;
    dom.recordBtn.disabled = typeof MediaRecorder === "undefined";
    dom.playCenterText.textContent = "Play 10-pull";
    applyMuteUi();
    updatePauseUi();

    drawStillPreview();
  } catch {
    dom.playCenterText.textContent = "Assets missing";
  }
}

dom.outcomeSelect.addEventListener("change", () => {
  state.outcomeMode = dom.outcomeSelect.value;
  state.resolvedOutcome = resolveOutcomeForPull(state.pull, false);
});

dom.playBtn.addEventListener("click", () => startPlayback());
dom.playCenterBtn.addEventListener("click", () => startPlayback());
dom.pauseBtn?.addEventListener("click", togglePause);
dom.muteBtn?.addEventListener("click", toggleMute);
dom.skipBtn.addEventListener("click", () => startPlayback({ startAtReveal: true }));
dom.recordBtn.addEventListener("click", () => startPlayback({ record: true }));

function handleRoll() {
  rollRandomPull();
  startPlayback();
}

dom.rollBtn.addEventListener("click", handleRoll);
dom.navRollBtn.addEventListener("click", handleRoll);

window.addEventListener("keydown", (ev) => {
  if (ev.target && ["INPUT", "SELECT", "TEXTAREA"].includes(ev.target.tagName)) return;
  if (ev.code === "Space" && !dom.playBtn.disabled) {
    ev.preventDefault();
    if (state.phase === "intro" || state.phase === "reveal") {
      togglePause();
    } else {
      startPlayback();
    }
  } else if ((ev.key === "m" || ev.key === "M")) {
    ev.preventDefault();
    toggleMute();
  } else if ((ev.key === "r" || ev.key === "R") && !dom.rollBtn.disabled) {
    ev.preventDefault();
    handleRoll();
  } else if ((ev.key === "s" || ev.key === "S") && !dom.skipBtn.disabled) {
    ev.preventDefault();
    startPlayback({ startAtReveal: true });
  }
});

init();
