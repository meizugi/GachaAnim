// GachaAnim — client-side layered Project SEKAI 3D pull renderer (video-only).
// Composites assets/intro_<outcome>.mp4 -> assets/reveal_base_<outcome>.mp4 + 10 cropped
// VP9-alpha orbs/slotXX_rY.webm overlays on one 1280x720 <canvas>.

const OUTCOME_LABELS = {
  auto: "Auto (by pull)",
  r04: "4★ Rainbow",
  r03_r04: "3★→4★ Flip",
  r03: "3★ Gold",
  r02: "2★ Blue",
};

const OUTCOME_KEYS = ["r04", "r03_r04", "r03", "r02"];
const TOTAL_DURATION = 19.4;

const dom = {
  canvas: document.getElementById("stageCanvas"),
  overlayPrompt: document.getElementById("overlayPrompt"),
  playCenterBtn: document.getElementById("playCenterBtn"),
  playCenterText: document.getElementById("playCenterText"),
  hudPhase: document.getElementById("hudPhase"),
  outcomeSelect: document.getElementById("outcomeSelect"),
  slotsGrid: document.getElementById("slotsGrid"),
  playBtn: document.getElementById("playBtn"),
  skipBtn: document.getElementById("skipBtn"),
  rollBtn: document.getElementById("rollBtn"),
  navRollBtn: document.getElementById("navRollBtn"),
  recordBtn: document.getElementById("recordBtn"),
  timelineSplitMark: document.getElementById("timelineSplitMark"),
  timelineFill: document.getElementById("timelineFill"),
  timeReadout: document.getElementById("timeReadout"),
};

const ctx = dom.canvas.getContext("2d", { alpha: false });

// In-memory Blob URL cache so every MP4/WebM downloads completely once and plays from RAM
// with zero mid-reveal network stalls or first-play flickering.
const blobUrlCache = new Map(); // url -> Promise<string>

// Mount pooled <video> elements inside a hidden DOM container so mobile Safari/Chrome never
// throttle or skip decoding detached video elements.
const mediaPoolHost = document.createElement("div");
mediaPoolHost.setAttribute("aria-hidden", "true");
mediaPoolHost.style.cssText =
  "position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0.001;overflow:hidden;pointer-events:none;";
document.body.appendChild(mediaPoolHost);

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

// Persistent pool of 12 blessed <video> elements (intro, reveal, 10 orbs) so mobile browsers
// keep user-gesture playback permission across the 14.2 s intro -> reveal handoff.
const mediaPool = {
  intro: createPooledVideo(),
  reveal: createPooledVideo(),
  orbs: Array.from({ length: 10 }, () => createPooledVideo()),
  unlocked: false,
};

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
  rafId: 0,
  runToken: 0,
  activeOrbs: [],
  recorder: null,
  recordedChunks: [],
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

function parseAvailableOrbs(manifest) {
  const perSlot = Array.from({ length: 10 }, () => new Set());
  for (const entry of Object.values(manifest.orbs || {})) {
    const s = Number(entry.slot);
    const r = Number(entry.rarity);
    if (s >= 0 && s < 10 && (r === 2 || r === 3 || r === 4)) {
      perSlot[s].add(r);
    }
  }
  return perSlot.map((set) => [...set].sort((a, b) => a - b));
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

// Synchronously touch every pooled <video> inside a user click/keypress so mobile Safari/Chrome
// bless all 12 elements before any async fetch/decode work runs.
function unlockMediaPoolSync() {
  if (mediaPool.unlocked) return;
  mediaPool.unlocked = true;
  const all = [mediaPool.intro, mediaPool.reveal, ...mediaPool.orbs];
  for (const v of all) {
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
      // On some mobile decoders readyState stays at 2 until play(); don't hang forever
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

function stopCurrentPlayback() {
  state.runToken++;
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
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

  const all = [mediaPool.intro, mediaPool.reveal, ...mediaPool.orbs];
  for (const v of all) {
    try {
      v.pause();
      v.playbackRate = 1;
    } catch {
      // ignore
    }
  }
  state.activeOrbs = [];
  dom.hudPhase.hidden = true;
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
}

function startRecordingCapture() {
  if (typeof MediaRecorder === "undefined" || !dom.canvas.captureStream) {
    return null;
  }
  const fps = Number(state.manifest?.fps || 60);
  const stream = dom.canvas.captureStream(fps);
  const mime =
    ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((m) =>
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
      ctx.drawImage(preview, 0, 0, dom.canvas.width, dom.canvas.height);
    }
    preview.removeAttribute("src");
    preview.load();
    preview.remove();
  } catch {
    if (state.phase === "idle") {
      ctx.fillStyle = "#05070c";
      ctx.fillRect(0, 0, dom.canvas.width, dom.canvas.height);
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

  const orbStart = Number(state.manifest.orbStart ?? 14.2);
  const introUrl = outcomeVideoUrl("intro", outcome);
  const revealUrl = outcomeVideoUrl("reveal_base", outcome);
  const orbSpecs = state.pull.map((rarity, slot) => {
    const key = `slot${String(slot).padStart(2, "0")}_r${rarity}`;
    const meta = state.manifest.orbs[key];
    if (!meta) throw new Error(`Missing orb layer ${key}`);
    return { meta, url: joinUrl(state.assetsBase, meta.file), video: mediaPool.orbs[slot] };
  });

  // Download every needed layer completely into RAM before playback begins so low-end / mobile
  // devices never suffer mid-reveal network stalls, missing orbs, or first-play flickering.
  const urlsToFetch = startAtReveal
    ? [revealUrl, ...orbSpecs.map((o) => o.url)]
    : [introUrl, revealUrl, ...orbSpecs.map((o) => o.url)];

  let loadedCount = 0;
  const totalCount = urlsToFetch.length;
  dom.playCenterText.textContent = `Loading layers (0/${totalCount})…`;

  let fetched;
  try {
    fetched = await Promise.all(
      urlsToFetch.map((u) =>
        fetchBlobUrl(u).then((blobUrl) => {
          loadedCount++;
          if (token === state.runToken) {
            dom.playCenterText.textContent = `Loading layers (${loadedCount}/${totalCount})…`;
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

  if (token !== state.runToken) return;
  const blobByUrl = new Map(fetched);

  dom.playCenterText.textContent = "Preparing decoders…";

  const intro = mediaPool.intro;
  const reveal = mediaPool.reveal;

  // Per-orb frame cache so if a decoder briefly seeks or drops a frame, the last good frame
  // stays visible instead of flickering blank.
  const orbs = orbSpecs.map((spec) => {
    const cacheCanvas = document.createElement("canvas");
    cacheCanvas.width = spec.meta.w;
    cacheCanvas.height = spec.meta.h;
    return {
      meta: spec.meta,
      video: spec.video,
      cacheCanvas,
      cacheCtx: cacheCanvas.getContext("2d"),
      hasCachedFrame: false,
      lastSeekAt: 0,
      lastKickAt: 0,
    };
  });
  state.activeOrbs = orbs;

  try {
    const decodeJobs = [
      loadPooledVideo(reveal, blobByUrl.get(revealUrl), { waitThrough: true }),
      ...orbSpecs.map((o) => loadPooledVideo(o.video, blobByUrl.get(o.url), { waitThrough: true })),
    ];
    if (!startAtReveal) {
      decodeJobs.unshift(loadPooledVideo(intro, blobByUrl.get(introUrl), { waitThrough: true }));
    }
    await Promise.all(decodeJobs);
    await Promise.all([
      !startAtReveal ? seekVideoZero(intro) : Promise.resolve(),
      seekVideoZero(reveal),
      ...orbs.map((o) => seekVideoZero(o.video)),
    ]);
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

    for (const o of orbs) {
      o.hasCachedFrame = false;
      o.cacheCtx.clearRect(0, 0, o.meta.w, o.meta.h);
      o.video.playbackRate = 1;
    }

    // Start reveal base and all 10 RAM-cached orbs together.
    await Promise.all([
      reveal.play().catch(() => {}),
      ...orbs.map((o) => o.video.play().catch(() => {})),
    ]);
  }

  function finishPlayback() {
    if (token !== state.runToken) return;
    state.phase = "done";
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
    if (token !== state.runToken) return;

    if (state.phase === "intro") {
      if (intro.readyState >= 2 && intro.videoWidth > 0) {
        ctx.drawImage(intro, 0, 0, dom.canvas.width, dom.canvas.height);
      }
      updateTimeUi(intro.currentTime, totalDur);
      if (intro.ended || (intro.duration && intro.currentTime >= intro.duration - 0.015)) {
        enterReveal();
      }
    } else if (state.phase === "reveal") {
      if (reveal.readyState >= 2 && reveal.videoWidth > 0) {
        ctx.drawImage(reveal, 0, 0, dom.canvas.width, dom.canvas.height);
      }
      const refTime = reveal.currentTime;
      for (const o of orbs) {
        const v = o.video;

        // If a mobile/low-end decoder paused or failed initial play(), kick it back into motion.
        if (v.paused && !v.ended && now - o.lastKickAt > 250) {
          o.lastKickAt = now;
          v.play().catch(() => {});
        }

        // Smooth rate-nudge sync avoids VP9 keyframe seek flicker; only hard-seek on large drift.
        if (!v.ended && !v.seeking) {
          const drift = refTime - v.currentTime; // positive = orb behind reveal
          const absDrift = Math.abs(drift);
          if (absDrift > 0.35 && now - o.lastSeekAt > 650) {
            o.lastSeekAt = now;
            v.playbackRate = 1;
            try {
              v.currentTime = Math.min(v.duration || refTime, refTime);
            } catch {
              // ignore
            }
          } else if (absDrift > 0.05) {
            v.playbackRate = drift > 0 ? 1.07 : 0.93;
          } else if (v.playbackRate !== 1) {
            v.playbackRate = 1;
          }
        }

        if (v.readyState >= 2 && !v.seeking && v.videoWidth > 0) {
          o.cacheCtx.clearRect(0, 0, o.meta.w, o.meta.h);
          o.cacheCtx.drawImage(v, 0, 0, o.meta.w, o.meta.h);
          o.hasCachedFrame = true;
          ctx.drawImage(v, o.meta.x, o.meta.y, o.meta.w, o.meta.h);
        } else if (o.hasCachedFrame) {
          ctx.drawImage(o.cacheCanvas, o.meta.x, o.meta.y, o.meta.w, o.meta.h);
        }
      }

      updateTimeUi(orbStart + refTime, totalDur);
      if (reveal.ended) {
        finishPlayback();
        return;
      }
    }

    state.rafId = requestAnimationFrame(drawTick);
  }

  if (startAtReveal) {
    await enterReveal();
  } else {
    state.phase = "intro";
    dom.hudPhase.hidden = false;
    dom.hudPhase.textContent = `${OUTCOME_LABELS[outcome] || outcome} · Intro`;
    await intro.play().catch(() => {});
  }

  state.rafId = requestAnimationFrame(drawTick);
}

async function init() {
  ctx.fillStyle = "#05070c";
  ctx.fillRect(0, 0, dom.canvas.width, dom.canvas.height);

  try {
    const { base, manifest } = await detectAssetsBase();
    state.assetsBase = base;
    state.manifest = manifest;
    dom.canvas.width = Number(manifest.width || 1280);
    dom.canvas.height = Number(manifest.height || 720);

    state.availableSlotRarities = parseAvailableOrbs(manifest);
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
    startPlayback();
  } else if ((ev.key === "r" || ev.key === "R") && !dom.rollBtn.disabled) {
    ev.preventDefault();
    handleRoll();
  } else if ((ev.key === "s" || ev.key === "S") && !dom.skipBtn.disabled) {
    ev.preventDefault();
    startPlayback({ startAtReveal: true });
  }
});

init();
