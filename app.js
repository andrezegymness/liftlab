/* LiftLab UI: upload, calibration, frame-by-frame pose, results, history (saved in this browser). */
(function () {
  "use strict";
  const C = window.LiftCore;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const KEY = "liftlab.v1";
  const ANALYSIS_FPS = 60;   // frames sampled per second of video
  const LB = 2.2046226218;

  // ---------- memory (this browser only; export/import to move it)
  function loadStore() {
    try {
      const d = JSON.parse(localStorage.getItem(KEY) || "null");
      if (d && Array.isArray(d.sets)) return { profile: d.profile || {}, sets: d.sets };
    } catch (e) { /* fall through */ }
    return { profile: {}, sets: [] };
  }
  let store = loadStore();
  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(store)); return true; } catch (e) { return false; }
  }

  // ---------- tabs
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("on", x === b));
    document.querySelectorAll("[data-panel]").forEach((p) => p.hidden = p.dataset.panel !== b.dataset.tab);
    if (b.dataset.tab === "history") renderHistory();
  }));

  // ---------- profile
  // Inputs are imperial (ft/in, lb); storage and maths are metric (cm, kg).
  function heightFromInputs() {
    const ft = parseFloat($("heightFt").value) || 0, inch = parseFloat($("heightIn").value) || 0;
    const total = ft * 12 + inch;
    return total > 0 ? total * 2.54 : NaN;
  }
  if (store.profile.heightCm) {
    const totalIn = store.profile.heightCm / 2.54;
    const ft = Math.floor(totalIn / 12);
    $("heightFt").value = ft;
    $("heightIn").value = Math.round((totalIn - ft * 12) * 2) / 2;
  }
  if (store.profile.bodyweightKg) $("bodyweight").value = Math.round(store.profile.bodyweightKg * LB * 10) / 10;
  ["heightFt", "heightIn", "bodyweight"].forEach((id) => $(id).addEventListener("change", () => {
    const cm = heightFromInputs();
    store.profile.heightCm = cm > 0 ? cm : undefined;
    const lb = parseFloat($("bodyweight").value);
    store.profile.bodyweightKg = lb > 0 ? lb / LB : undefined;
    persist();
  }));

  // ---------- video + calibration
  const video = $("video"), cal = $("calCanvas"), cctx = cal.getContext("2d");
  const base = document.createElement("canvas");
  let calPts = [], videoReady = false, fileURL = null;

  function once(el, ev, ms = 2000) {
    return new Promise((res) => {
      const fin = () => { el.removeEventListener(ev, fin); res(); };
      el.addEventListener(ev, fin);
      setTimeout(fin, ms);
    });
  }

  function setFile(file) {
    if (!file || !file.type.startsWith("video/")) return fail("That file is not a video. Choose an MP4 or MOV.");
    if (fileURL) URL.revokeObjectURL(fileURL);
    fileURL = URL.createObjectURL(file);
    videoReady = false;
    video.src = fileURL;
    $("fileName").textContent = file.name;
    show("Loading video…");
  }
  $("fileInput").addEventListener("change", (e) => setFile(e.target.files[0]));
  const drop = $("dropZone");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("hot"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("hot"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("hot"); setFile(e.dataTransfer.files[0]); });

  video.addEventListener("loadeddata", async () => {
    base.width = cal.width = video.videoWidth;
    base.height = cal.height = video.videoHeight;
    video.currentTime = 0;
    await once(video, "seeked");
    base.getContext("2d").drawImage(video, 0, 0, base.width, base.height);
    videoReady = true;
    calPts = [];
    redrawCal();
    $("videoInfo").textContent = `${video.videoWidth}×${video.videoHeight}, ${video.duration.toFixed(1)} s`;
    show("Video loaded. Calibrate, then analyse.");
  });

  function redrawCal() {
    if (!videoReady) return;
    cctx.drawImage(base, 0, 0);
    cctx.lineWidth = Math.max(2, cal.width / 300);
    cctx.strokeStyle = "#5eead4"; cctx.fillStyle = "#5eead4";
    calPts.forEach(([x, y]) => { cctx.beginPath(); cctx.arc(x, y, cal.width / 120, 0, 7); cctx.fill(); });
    if (calPts.length === 2) {
      cctx.beginPath(); cctx.moveTo(...calPts[0]); cctx.lineTo(...calPts[1]); cctx.stroke();
    }
    updateCalStatus();
  }

  cal.addEventListener("click", (e) => {
    if (!videoReady) return;
    const r = cal.getBoundingClientRect();
    const x = ((e.clientX - r.left) * cal.width) / r.width;
    const y = ((e.clientY - r.top) * cal.height) / r.height;
    if (calPts.length >= 2) calPts = [];
    calPts.push([x, y]);
    $("calMode").value = "plate";
    redrawCal();
  });
  $("calReset").addEventListener("click", () => { calPts = []; redrawCal(); });

  function updateCalStatus() {
    const mode = $("calMode").value;
    if (mode === "height") { $("calStatus").textContent = "Scale comes from your height. Less accurate than a plate."; return; }
    if (calPts.length < 2) { $("calStatus").textContent = `Tap the left and right edges of a 450 mm plate (${calPts.length}/2).`; return; }
    const px = Math.hypot(calPts[1][0] - calPts[0][0], calPts[1][1] - calPts[0][1]);
    $("calStatus").textContent = `Plate = ${px.toFixed(0)} px across, ${(px / 0.45).toFixed(0)} px per metre.`;
  }
  $("calMode").addEventListener("change", updateCalStatus);

  // ---------- status
  function show(msg) { $("status").textContent = msg; $("status").className = "status"; }
  function fail(msg) { $("status").textContent = msg; $("status").className = "status bad"; $("busy").hidden = true; return null; }

  // ---------- pose (MediaPipe legacy solution, model served from the same CDN)
  let pose = null, poseInit = null, lastRes = null;
  function ensurePose() {
    if (poseInit) return poseInit;
    if (typeof Pose === "undefined") throw new Error("The pose library did not load. Check your connection, or try another browser.");
    pose = new Pose({ locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${f}` });
    pose.setOptions({ modelComplexity: 1, smoothLandmarks: false, enableSegmentation: false,
      minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
    pose.onResults((r) => { lastRes = r; });
    poseInit = pose.initialize().catch((e) => { poseInit = null; pose = null; throw e; });
    return poseInit;
  }

  function seekTo(t) {
    return new Promise((res) => {
      if (Math.abs(video.currentTime - t) < 0.0005) return res();
      const fin = () => { video.removeEventListener("seeked", fin); res(); };
      video.addEventListener("seeked", fin);
      setTimeout(fin, 1500);
      video.currentTime = t;
    });
  }

  function fillGaps(arr) {
    const out = arr.slice();
    if (arr.filter((v) => Number.isFinite(v)).length < 2) throw new Error("bar not found in enough frames");
    for (let i = 0; i < out.length; i++) {
      if (Number.isFinite(out[i])) continue;
      let a = null, b = null;
      for (let j = i - 1; j >= 0; j--) if (Number.isFinite(out[j])) { a = j; break; }
      for (let j = i + 1; j < out.length; j++) if (Number.isFinite(arr[j])) { b = j; break; }
      if (a === null) out[i] = arr[b];
      else if (b === null) out[i] = out[a];
      else out[i] = out[a] + ((out[b] - out[a]) * (i - a)) / (b - a);
    }
    return out;
  }
  const median = (a) => { const s = a.slice().sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };

  // ---------- analysis
  let last = null;
  async function runAnalysis() {
    const ex = $("exercise").value;
    const unit = $("unit").value;
    const loadIn = parseFloat($("load").value);
    const heightCm = heightFromInputs();
    const mode = $("calMode").value;
    if (!fileURL || !videoReady) return fail("Choose a video first.");
    if (!(loadIn > 0)) return fail("Enter the load on the bar.");
    if (mode === "plate" && calPts.length < 2) return fail("Tap two edges of a plate in the first frame, or switch to height calibration.");
    if (mode === "height" && !(heightCm > 0)) return fail("Enter your height for height calibration.");
    if (heightCm > 0) { store.profile.heightCm = heightCm; persist(); }

    $("busy").hidden = false; $("results").hidden = true;
    try {
      await ensurePose();
    } catch (e) {
      return fail(`The pose model could not load (${e.message}). Pages like this sandbox often block that download. Host the LiftLab folder on GitHub Pages and open it there.`);
    }

    const dur = video.duration;
    const times = [];
    for (let t = 0; t <= dur; t += 1 / ANALYSIS_FPS) times.push(t);
    const frames = [], stamps = [];
    for (let i = 0; i < times.length; i++) {
      await seekTo(times[i]);
      lastRes = null;
      try { await pose.send({ image: video }); } catch (e) { /* treat as lost frame */ }
      const lm = lastRes && lastRes.poseLandmarks;
      frames.push(lm ? lm.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility ?? 0 })) : null);
      stamps.push(video.currentTime);
      if (i % 5 === 0) {
        $("progress").value = (i + 1) / times.length;
        $("busyText").textContent = `Reading frame ${i + 1} of ${times.length}…`;
      }
    }

    const W = video.videoWidth, H = video.videoHeight;
    const gate = C.qualityGate(frames);
    const cam = C.classifyAngle(frames, W, H);
    renderCamera(cam, gate);
    if (!gate.ok) { $("busy").hidden = true; show("Analysis stopped. See the camera advice below."); return; }

    const diffs = []; for (let i = 1; i < stamps.length; i++) if (stamps[i] > stamps[i - 1]) diffs.push(stamps[i] - stamps[i - 1]);
    const fps = 1 / median(diffs);

    const side = C.pickSide(frames), ids = C.SIDE[side];
    const key = ex === "squat" ? ids.shoulder : ids.wrist;
    const bx = frames.map((f) => (f && f[key] ? f[key].x * W : NaN));
    const by = frames.map((f) => (f && f[key] ? f[key].y * H : NaN));

    let ppm;
    if (mode === "plate") {
      ppm = Math.hypot(calPts[1][0] - calPts[0][0], calPts[1][1] - calPts[0][1]) / C.PLATE_M;
    } else {
      let span = 0;
      for (const f of frames) if (f && f[C.NOSE] && f[ids.ankle]) span = Math.max(span, (f[ids.ankle].y - f[C.NOSE].y) * H);
      if (span <= 0) return fail("Could not measure your height in the clip. Use plate calibration instead.");
      ppm = span / ((heightCm / 100) * C.NOSE_ANKLE_FRAC);
    }

    const hx = fillGaps(bx), hy = fillGaps(by);
    const n0 = Math.min(5, hy.length);
    const y0 = median(hy.slice(0, n0)), x0 = median(hx.slice(0, n0));
    const heightM = hy.map((y) => (y0 - y) / ppm);
    const horizM = hx.map((x) => (x - x0) / ppm);

    const loadKg = unit === "lb" ? loadIn / LB : loadIn;
    const { reps, series } = C.analyseReps(heightM, horizM, fps, loadKg);

    const angles = (fi) => {
      const f = frames[fi];
      if (!f) return {};
      const P = (i) => [f[i].x * W, f[i].y * H];
      const sh = P(ids.shoulder), hp = P(ids.hip), kn = P(ids.knee), an = P(ids.ankle);
      return { hip: C.angleDeg(sh, hp, kn), knee: C.angleDeg(hp, kn, an), back: C.angleDeg(sh, hp, [hp[0], hp[1] - 1]) };
    };
    for (const r of reps) {
      const b = angles(r.startFrame), t = angles(r.endFrame);
      r.hipBottom = b.hip; r.kneeBottom = b.knee;
      r.lockoutBackDeg = t.back; r.hipLockout = t.hip;
    }

    const sum = C.setSummary(reps);
    const pool = store.sets.filter((s) => s.exercise === ex).map((s) => ({ load: s.loadKg, v: s.bestMeanV }));
    if (sum.reps) pool.push({ load: loadKg, v: sum.bestMeanV });
    const est = pool.length ? C.estimate1RM(pool.map((p) => p.load), pool.map((p) => p.v), ex) : { e1rmKg: null, reason: "no data" };
    const same = store.sets.filter((s) => s.exercise === ex && Math.abs(s.loadKg - loadKg) < 0.5).slice(-1)[0] || null;
    const insights = C.coach({
      exercise: ex, unit, angle: cam.angle, rpe: parseFloat($("rpe").value) || null,
      reps, summary: sum,
      sameLoad: same ? { date: same.date.slice(0, 10), meanV: same.bestMeanV } : null,
      e1rm: est.e1rmKg,
    });

    last = { ex, unit, loadIn, loadKg, reps, sum, insights, cam, est, fps, series, heightM, side, ppm, frames: frames.length };
    $("busy").hidden = true;
    show(`Done: ${reps.length} reps found.`);
    renderResults();
  }

  // ---------- rendering
  function renderCamera(cam, gate) {
    const info = C.CAMERA[cam.angle] || C.CAMERA.unknown;
    const probs = gate.problems.map((p) => `<li>${esc(p)}</li>`).join("");
    $("camera").innerHTML = `
      <h3>${esc(info.title)} <span class="pill">${(gate.coverage * 100).toFixed(0)}% of frames read</span></h3>
      <p><b>What this view can measure:</b> ${esc(info.can)}</p>
      <p><b>Where to place the camera:</b> ${esc(info.place)}</p>
      ${probs ? `<div class="warnbox"><b>Fix before re-running:</b><ul>${probs}</ul></div>` : ""}`;
    $("camera").hidden = false;
  }

  function fmt(n, d = 2) { return Number.isFinite(n) ? n.toFixed(d) : "–"; }

  function renderResults() {
    const L = last;
    const s = L.sum;
    const card = (label, value, sub = "") => `<div class="card"><div class="lbl">${esc(label)}</div><div class="val">${value}</div><div class="sub">${esc(sub)}</div></div>`;
    const e1 = L.est.e1rmKg ? `${Math.round(L.est.e1rmKg)} ${L.unit}` : "Needs 2 loads";
    $("summary").innerHTML = [
      card("Reps", s.reps, `${L.ex} at ${L.loadIn} ${L.unit}`),
      card("Best mean speed", `${fmt(s.bestMeanV)} m/s`, `peak ${fmt(s.bestPeakV)} m/s`),
      card("Best mean power", `${Math.round(s.bestMeanP)} W`, `peak ${Math.round(s.bestPeakP)} W`),
      card("Velocity loss", `${fmt(s.velocityLossPct, 0)}%`, "fastest rep to last"),
      card("Estimated 1RM", e1, L.est.reason || (L.est.warning ? L.est.warning : `v1RM ${L.est.v1rmUsed} m/s`)),
      card("Avg range", `${fmt(s.meanRom * 100, 0)} cm`, `max drift ${fmt(s.maxDrift * 100, 1)} cm`),
    ].join("");

    $("repRows").innerHTML = L.reps.map((r) => `<tr>
      <td>${r.index}</td><td>${fmt(r.conTime)} s</td><td>${fmt(r.meanV, 3)}</td><td>${fmt(r.peakV, 3)}</td>
      <td>${Math.round(r.meanP)}</td><td>${fmt(r.rom * 100, 0)}</td><td>${fmt(r.drift * 100, 1)}</td>
      <td>${fmt(r.velocityLossPct, 0)}%</td></tr>`).join("");

    $("insights").innerHTML = L.insights.map((t) => `<div class="insight ${esc(t.level)}">
      <div class="it">${esc(t.title)}</div>
      ${t.detail ? `<p>${esc(t.detail)}</p>` : ""}
      ${t.actions && t.actions.length ? `<b>Do this</b><ul>${t.actions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
      ${t.workouts && t.workouts.length ? `<b>Workouts</b><ul>${t.workouts.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
      ${t.stretches && t.stretches.length ? `<b>Mobility (optional)</b><ul>${t.stretches.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
    </div>`).join("");

    $("results").hidden = false;
    $("saveNote").textContent = "";
    drawChart($("chart"), L.series, L.reps, L.fps);
  }

  function drawChart(cv, series, reps, fps) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 600, h = 220;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const v = series.v, n = v.length;
    const pad = { l: 40, r: 10, t: 12, b: 24 };
    const vmax = Math.max(0.3, ...v) * 1.1, vmin = Math.min(0, ...v) * 1.1;
    const X = (i) => pad.l + (i / (n - 1)) * (w - pad.l - pad.r);
    const Y = (val) => pad.t + (1 - (val - vmin) / (vmax - vmin)) * (h - pad.t - pad.b);
    g.fillStyle = "rgba(94,234,212,0.12)";
    reps.forEach((r) => g.fillRect(X(r.startFrame), pad.t, X(r.endFrame) - X(r.startFrame), h - pad.t - pad.b));
    g.strokeStyle = "rgba(255,255,255,0.15)"; g.beginPath(); g.moveTo(pad.l, Y(0)); g.lineTo(w - pad.r, Y(0)); g.stroke();
    g.strokeStyle = "#5eead4"; g.lineWidth = 2; g.beginPath();
    v.forEach((val, i) => (i ? g.lineTo(X(i), Y(val)) : g.moveTo(X(i), Y(val))));
    g.stroke();
    g.fillStyle = "#9aa4b2"; g.font = "12px system-ui";
    g.fillText(`${vmax.toFixed(1)} m/s`, 2, pad.t + 10);
    g.fillText("0", 20, Y(0) + 4);
    g.fillText(`${(n / fps).toFixed(1)} s`, w - 40, h - 6);
    g.fillText("shaded = concentric", pad.l, h - 6);
  }

  // ---------- save + history
  $("saveBtn").addEventListener("click", () => {
    if (!last) return;
    const L = last, s = L.sum;
    const set = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      date: new Date().toISOString(),
      exercise: L.ex, unit: L.unit, loadKg: +L.loadKg.toFixed(2), loadEntered: L.loadIn,
      rpe: parseFloat($("rpe").value) || null, notes: $("notes").value.trim(),
      reps: s.reps, bestMeanV: +s.bestMeanV.toFixed(4), bestPeakV: +s.bestPeakV.toFixed(4),
      bestMeanP: Math.round(s.bestMeanP), lossPct: +s.velocityLossPct.toFixed(1),
      romM: +s.meanRom.toFixed(3), driftM: +s.maxDrift.toFixed(3), camera: L.cam.angle,
      meanVs: L.reps.map((r) => +r.meanV.toFixed(3)),
      insights: L.insights.map((t) => t.title),
    };
    store.sets.push(set);
    if (persist()) $("saveNote").textContent = "Saved to this browser's history.";
    else $("saveNote").textContent = "Could not save: browser storage is blocked. Use Backup to keep a copy.";
  });

  $("histEx").addEventListener("change", renderHistory);
  $("histRows").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-del]");
    if (!b) return;
    if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Confirm delete"; return; }
    store.sets = store.sets.filter((s) => s.id !== b.dataset.del);
    persist(); renderHistory();
  });

  function renderHistory() {
    const sel = $("histEx").value;
    const sets = store.sets.filter((s) => sel === "all" || s.exercise === sel);
    $("histCount").textContent = `${sets.length} saved set${sets.length === 1 ? "" : "s"}`;

    let analysis = "";
    if (sel !== "all" && sets.length) {
      const byLoad = new Map();
      for (const s of sets) {
        const k = s.loadKg.toFixed(1);
        if (!byLoad.has(k)) byLoad.set(k, []);
        byLoad.get(k).push(s);
      }
      const rows = [...byLoad.entries()].sort((a, b) => +a[0] - +b[0]).map(([k, arr]) => {
        const first = arr[0], last2 = arr[arr.length - 1];
        const best = Math.max(...arr.map((s) => s.bestMeanV));
        const change = arr.length > 1 ? ((last2.bestMeanV - first.bestMeanV) / first.bestMeanV) * 100 : null;
        return `<tr><td>${esc(k)} kg</td><td>${arr.length}</td><td>${fmt(best, 3)}</td>
          <td>${change === null ? "–" : (change >= 0 ? "+" : "") + change.toFixed(0) + "%"}</td>
          <td>${esc(new Date(last2.date).toLocaleDateString())}</td></tr>`;
      }).join("");
      const est = C.estimate1RM(sets.map((s) => s.loadKg), sets.map((s) => s.bestMeanV), sel);
      analysis = `<h3>${esc(sel)}: by load</h3>
        <table><thead><tr><th>Load</th><th>Sets</th><th>Best m/s</th><th>First→last</th><th>Last</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="note">${est.e1rmKg ? `Estimated 1RM from all saved sets: <b>${Math.round(est.e1rmKg)} kg</b> (fit R² ${est.r2}).` : `Estimated 1RM: ${esc(est.reason)}.`}</p>`;
    }
    $("analysis").innerHTML = analysis;

    $("histRows").innerHTML = sets.slice().reverse().map((s) => `<tr>
      <td>${esc(new Date(s.date).toLocaleDateString())}</td><td>${esc(s.exercise)}</td>
      <td>${esc(s.loadEntered)} ${esc(s.unit)}</td><td>${s.rpe ?? "–"}</td><td>${s.reps}</td>
      <td>${fmt(s.bestMeanV, 3)}</td><td>${fmt(s.lossPct, 0)}%</td>
      <td>${esc(s.notes || "")}</td>
      <td><button class="ghost" data-del="${esc(s.id)}">Delete</button></td></tr>`).join("")
      || `<tr><td colspan="9" class="note">No sets yet. Analyse a video and save it.</td></tr>`;
  }

  $("copyBackup").addEventListener("click", async () => {
    const txt = JSON.stringify(store, null, 2);
    $("backupBox").value = txt;
    try {
      await navigator.clipboard.writeText(txt);
      $("backupNote").textContent = "Backup copied. Paste it into Restore on another device.";
    } catch (e) {
      $("backupBox").select();
      $("backupNote").textContent = "Clipboard blocked. The backup is in the box; copy it by hand.";
    }
  });
  $("restoreBtn").addEventListener("click", () => {
    let d;
    try { d = JSON.parse($("backupBox").value); } catch (e) { $("backupNote").textContent = "That is not valid backup text."; return; }
    if (!d || !Array.isArray(d.sets)) { $("backupNote").textContent = "No sets found in that text."; return; }
    const ids = new Set(store.sets.map((s) => s.id));
    let added = 0;
    for (const s of d.sets) if (s && s.id && !ids.has(s.id)) { store.sets.push(s); ids.add(s.id); added++; }
    persist(); renderHistory();
    $("backupNote").textContent = `Restored ${added} new set${added === 1 ? "" : "s"}.`;
  });

  $("analyzeBtn").addEventListener("click", () => runAnalysis().catch((e) => fail(`Analysis failed: ${e.message}`)));
  window.addEventListener("resize", () => { if (last && !$("results").hidden) drawChart($("chart"), last.series, last.reps, last.fps); });
  show("Choose a video to start. Works best with a side or 3/4 view.");
})();
