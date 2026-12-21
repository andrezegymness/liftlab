/* LiftLab core: pure functions, no DOM.
 * Loads as a plain script in the browser (globals on window.LiftCore)
 * and as a CommonJS module in Node for tests.
 */
(function (root) {
  "use strict";

  const G = 9.80665;
  const PLATE_M = 0.450;            // competition bumper plate diameter
  const NOSE_ANKLE_FRAC = 0.89;     // nose-to-ankle as a fraction of stature (approximate)
  const V1RM = { squat: 0.30, bench: 0.15, deadlift: 0.18 };  // literature starting points, calibrate
  const SIDE = {
    left:  { shoulder: 11, hip: 23, knee: 25, ankle: 27, wrist: 15 },
    right: { shoulder: 12, hip: 24, knee: 26, ankle: 28, wrist: 16 },
  };
  const NOSE = 0;

  // ---------- small linear algebra

  function invert(M) {
    const n = M.length;
    const A = M.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      const d = A[c][c];
      if (Math.abs(d) < 1e-12) throw new Error("singular matrix");
      for (let j = 0; j < 2 * n; j++) A[c][j] /= d;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = A[r][c];
        for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[c][j];
      }
    }
    return A.map((r) => r.slice(n));
  }

  function factorial(n) { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f; }

  // Savitzky-Golay weights for a centred window of odd length w.
  function sgWeights(w, poly, deriv) {
    const h = (w - 1) / 2, k = poly + 1;
    const A = [];
    for (let i = -h; i <= h; i++) {
      const row = [];
      for (let j = 0; j < k; j++) row.push(Math.pow(i, j));
      A.push(row);
    }
    const N = Array.from({ length: k }, () => new Array(k).fill(0));
    for (const row of A) for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) N[a][b] += row[a] * row[b];
    const Ni = invert(N);
    return A.map((row) => {
      let s = 0;
      for (let b = 0; b < k; b++) s += Ni[deriv][b] * row[b];
      return s * factorial(deriv);
    });
  }

  // Filter with edge replication. Output has the same length as the input.
  function sgFilter(y, w, poly, deriv, fps) {
    const wts = sgWeights(w, poly, deriv), h = (w - 1) / 2, n = y.length;
    const scale = Math.pow(fps, deriv);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < w; k++) {
        let idx = i + k - h;
        if (idx < 0) idx = 0;
        if (idx >= n) idx = n - 1;
        s += wts[k] * y[idx];
      }
      out[i] = s * scale;
    }
    return out;
  }

  function smoothKin(y, fps, windowS = 0.2) {
    const n = y.length;
    if (n < 7) throw new Error("need at least 7 samples");
    let w = Math.max(5, Math.round(windowS * fps));
    if (w % 2 === 0) w += 1;
    if (w >= n) { w = n - 1; if (w % 2 === 0) w -= 1; }
    return {
      pos: sgFilter(y, w, 2, 0, fps),
      vel: sgFilter(y, w, 2, 1, fps),
      acc: sgFilter(y, w, 2, 2, fps),
    };
  }

  // ---------- phases and reps

  function runs(mask) {
    const out = [];
    let s = -1;
    for (let i = 0; i <= mask.length; i++) {
      const on = i < mask.length && mask[i];
      if (on && s < 0) s = i;
      if (!on && s >= 0) { out.push([s, i - 1]); s = -1; }
    }
    return out;
  }

  function findPhases(vel, fps, thresh = 0.05, minDur = 0.25) {
    const minN = Math.max(2, Math.round(minDur * fps));
    const keep = (r) => r[1] - r[0] + 1 >= minN;
    return {
      con: runs(vel.map((v) => v > thresh)).filter(keep),
      ecc: runs(vel.map((v) => v < -thresh)).filter(keep),
    };
  }

  const mean = (a) => (a.length ? a.reduce((p, q) => p + q, 0) / a.length : NaN);
  const sd = (a) => {
    if (a.length < 2) return 0;
    const m = mean(a);
    return Math.sqrt(a.reduce((p, q) => p + (q - m) ** 2, 0) / (a.length - 1));
  };

  // height (m, up positive), horiz (m), fps, loadKg -> { reps, series }
  function analyseReps(height, horiz, fps, loadKg, opts = {}) {
    const thresh = opts.thresh ?? 0.05;
    const minDur = opts.minDuration ?? 0.25;
    const minDisp = opts.minDisplacement ?? 0.15;
    const K = smoothKin(height, fps);
    const h = K.pos, v = K.vel, a = K.acc;
    const xs = smoothKin(horiz, fps).pos;
    const { con, ecc } = findPhases(v, fps, thresh, minDur);
    const power = v.map((vi, i) => loadKg * (G + a[i]) * vi);

    const reps = [];
    for (const [s, e] of con) {
      const rom = h[e] - h[s];
      if (rom < minDisp) continue;
      const n = e - s + 1;
      const seg = v.slice(s, e + 1);
      const segP = power.slice(s, e + 1);
      const following = ecc.find((r) => r[0] > e);
      let drift = 0;
      for (let i = s; i <= e; i++) drift = Math.max(drift, Math.abs(xs[i] - xs[s]));

      // Sticking point: height fraction of the lowest velocity after the first 20% of the rep.
      let minI = -1, minV = Infinity;
      for (let i = Math.floor(0.2 * n); i < n; i++) if (seg[i] < minV) { minV = seg[i]; minI = i; }
      const stickingFrac = minI >= 0 ? (h[s + minI] - h[s]) / rom : 0.5;

      // Lockout strength: mean velocity in the top third of the ROM relative to the whole rep.
      const top = [];
      for (let i = 0; i < n; i++) if ((h[s + i] - h[s]) / rom >= 2 / 3) top.push(seg[i]);
      const lockoutRatio = (top.length ? mean(top) : mean(seg)) / mean(seg);

      reps.push({
        index: reps.length + 1,
        startFrame: s,
        endFrame: e,
        conTime: n / fps,
        eccTime: following ? (following[1] - following[0] + 1) / fps : null,
        meanV: mean(seg),
        peakV: Math.max(...seg),
        meanP: mean(segP),
        peakP: Math.max(...segP),
        rom,
        drift,
        stickingFrac,
        lockoutRatio,
        velocityLossPct: 0,
      });
    }
    if (reps.length) {
      const fastest = Math.max(...reps.map((r) => r.meanV));
      for (const r of reps) r.velocityLossPct = fastest > 0 ? (100 * (fastest - r.meanV)) / fastest : 0;
    }
    return { reps, series: { h, v, a, p: power, x: xs } };
  }

  function setSummary(reps) {
    if (!reps.length) return { reps: 0 };
    const best = reps.reduce((b, r) => (r.meanV > b.meanV ? r : b), reps[0]);
    const last = reps[reps.length - 1];
    return {
      reps: reps.length,
      bestMeanV: best.meanV,
      bestPeakV: Math.max(...reps.map((r) => r.peakV)),
      bestMeanP: Math.max(...reps.map((r) => r.meanP)),
      bestPeakP: Math.max(...reps.map((r) => r.peakP)),
      meanConTime: mean(reps.map((r) => r.conTime)),
      meanRom: mean(reps.map((r) => r.rom)),
      maxDrift: Math.max(...reps.map((r) => r.drift)),
      velocityLossPct: best.meanV > 0 ? (100 * (best.meanV - last.meanV)) / best.meanV : 0,
    };
  }

  // ---------- strength estimate

  // loads and mean velocities (one pair per set) -> 1RM from load = a + b*v, using v1RM.
  function estimate1RM(loads, vels, exercise, v1rm, minR2 = 0.8) {
    const v1 = v1rm ?? V1RM[exercise];
    const pts = new Map();
    loads.forEach((l, i) => {
      const key = `${Math.round(l * 100)}|${vels[i].toFixed(4)}`;
      pts.set(key, [l, vels[i]]);
    });
    const list = [...pts.values()];
    const distinctLoads = new Set(list.map((p) => p[0].toFixed(2)));
    if (distinctLoads.size < 2) return { e1rmKg: null, reason: "need sets at two or more different loads" };
    const x = list.map((p) => p[1]), y = list.map((p) => p[0]);
    const mx = mean(x), my = mean(y);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < x.length; i++) {
      sxy += (x[i] - mx) * (y[i] - my);
      sxx += (x[i] - mx) ** 2;
      syy += (y[i] - my) ** 2;
    }
    if (sxx === 0) return { e1rmKg: null, reason: "velocities do not vary across loads" };
    const b = sxy / sxx, a = my - b * mx;
    if (b >= 0) return { e1rmKg: null, reason: "heavier sets are not slower in this data" };
    const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
    const out = { e1rmKg: +(a + b * v1).toFixed(1), slope: b, intercept: a, r2: +r2.toFixed(3), v1rmUsed: v1 };
    if (r2 < minR2) out.warning = `low fit (R2 ${r2.toFixed(2)}): treat as rough`;
    return out;
  }

  // ---------- geometry

  function angleDeg(a, b, c) {
    const ba = [a[0] - b[0], a[1] - b[1]], bc = [c[0] - b[0], c[1] - b[1]];
    const d = Math.hypot(...ba) * Math.hypot(...bc);
    if (d === 0) return NaN;
    const cos = Math.max(-1, Math.min(1, (ba[0] * bc[0] + ba[1] * bc[1]) / d));
    return (Math.acos(cos) * 180) / Math.PI;
  }

  // frames: array of 33-landmark arrays ({x,y,visibility}, normalised) or null
  function pickSide(frames) {
    const score = {};
    for (const side of Object.keys(SIDE)) {
      const vals = [];
      for (const f of frames) {
        if (!f) continue;
        for (const id of Object.values(SIDE[side])) vals.push(f[id].visibility ?? 0);
      }
      score[side] = vals.length ? mean(vals) : 0;
    }
    return score.left >= score.right ? "left" : "right";
  }

  // Camera angle from shoulder width relative to torso length (median over frames).
  function classifyAngle(frames, W, H) {
    const ratios = [];
    for (const f of frames) {
      if (!f) continue;
      const ls = f[11], rs = f[12], lh = f[23], rh = f[24];
      if (!ls || !rs || !lh || !rh) continue;
      const sw = Math.hypot((ls.x - rs.x) * W, (ls.y - rs.y) * H);
      const torso = Math.hypot(((ls.x + rs.x - lh.x - rh.x) / 2) * W, ((ls.y + rs.y - lh.y - rh.y) / 2) * H);
      if (torso > 1) ratios.push(sw / torso);
    }
    if (ratios.length < 5) return { angle: "unknown", ratio: null };
    ratios.sort((p, q) => p - q);
    const med = ratios[Math.floor(ratios.length / 2)];
    const angle = med < 0.25 ? "side" : med > 0.55 ? "front" : "three_quarter";
    return { angle, ratio: +med.toFixed(3) };
  }

  const CAMERA = {
    side: {
      title: "Side view",
      can: "Everything: velocity, power, reps, range of motion, bar path (forward/back), joint angles.",
      cannot: "Nothing essential.",
      place: "Phone at hip height, 2 to 3 m away, square to the side of the lifter. Whole body and bar in frame.",
    },
    three_quarter: {
      title: "3/4 view",
      can: "Velocity, power, reps, range of motion and bar path. Joint angles are approximate.",
      cannot: "Exact joint angles and exact depth.",
      place: "Phone about 45 degrees in front of the lifter, hip height, 2 to 3 m away. Keep the whole body in frame.",
    },
    front: {
      title: "Front view",
      can: "Velocity, power, reps, range of motion and sideways bar path.",
      cannot: "Joint angles, depth and forward/back bar path. Film from the side or 3/4 for technique.",
      place: "Phone square to the front at hip height, 2 to 3 m away. For technique, add a second clip from the side.",
    },
    unknown: {
      title: "Angle not clear",
      can: "Nothing yet.",
      cannot: "Angle detection needs the lifter visible for most of the clip.",
      place: "Keep the lifter's shoulders, hips, knees and ankles in frame for the whole set.",
    },
  };

  // Quality gate. Returns { ok, coverage, problems[] }.
  function qualityGate(frames) {
    const n = frames.length;
    const withPose = frames.filter(Boolean).length;
    const coverage = n ? withPose / n : 0;
    const problems = [];
    const rate = (id) => frames.filter((f) => f && (f[id].visibility ?? 0) > 0.5).length / Math.max(1, n);
    if (coverage < 0.6) problems.push(`The lifter was only detected in ${(coverage * 100).toFixed(0)}% of frames. Keep the whole body in frame, and add light if the room is dark.`);
    if (rate(27) + rate(28) < 0.6) problems.push("Ankles are often out of frame. Move the camera back or lower it so feet stay in view.");
    if (rate(15) + rate(16) < 0.6) problems.push("Hands or bar are often hidden. Check the camera isn't blocked and the bar is on the lifter's hands.");
    return { ok: coverage >= 0.6, coverage, problems };
  }

  // ---------- coaching

  const ZONES = {
    deadlift: { bottom: "off the floor", mid: "around the knees", top: "lockout" },
    squat: { bottom: "the bottom of the squat", mid: "mid-range", top: "lockout" },
    bench: { bottom: "off the chest", mid: "mid-range", top: "lockout" },
  };
  const WORK = {
    deadlift: {
      bottom: ["Pause deadlifts from the floor, 2 s pause", "Deficit deadlifts at about 60 to 70% of your working load"],
      mid: ["Block pulls from knee height", "Paused deadlifts just above the knee"],
      top: ["Rack pulls just below lockout", "Top-range pauses, 1 to 2 s at lockout"],
    },
    squat: {
      bottom: ["Pause squats, 2 s in the hole", "Box squats at a fixed depth"],
      mid: ["Tempo squats (3 s down, 1 s pause, 1 s up)", "Front squats"],
      top: ["Pin or rack squats from just below lockout", "Speed squats at 50 to 60%"],
    },
    bench: {
      bottom: ["Pause bench, 1 to 2 s on the chest", "Spoto press"],
      mid: ["Close-grip bench press", "Dumbbell bench press"],
      top: ["Board press (lockout focus)", "Pin press just off the chest"],
    },
  };
  const MOBILITY = {
    deadlift: ["Hamstring and hip-flexor mobility, 2 to 3 times a week (optional, not a diagnosis)"],
    squat: ["Ankle and hip-flexor mobility before squat sessions (optional)"],
    bench: ["Lat and chest stretch before pressing (optional)"],
  };
  const pct = (x) => `${Math.round(x)}%`;

  // ctx: { exercise, unit, angle, rpe, reps, summary, sameLoad: {date, meanV}|null, e1rm: number|null }
  function coach(ctx) {
    const out = [];
    const R = ctx.reps || [];
    const s = ctx.summary || {};
    const ex = ctx.exercise;
    if (!R.length) {
      return [{ level: "warn", title: "No reps detected", detail: "The bar never moved far enough up for a rep to count.", actions: ["Check the calibration, the camera framing and that the whole lift is in the clip."], workouts: [], stretches: [] }];
    }

    const loss = s.velocityLossPct;
    if (loss >= 25) {
      out.push({ level: "warn", title: `Speed fell ${pct(loss)} across the set`,
        detail: "A drop this large means the set was taken close to failure. For strength work, many coaches cap the drop at about 15 to 20%.",
        actions: ["Stop 1 to 2 reps earlier, or rest longer between sets.", "Use the same cap next session."] });
    } else if (loss <= 10 && R.length >= 3) {
      out.push({ level: "good", title: `Speed held up (${pct(loss)} drop)`,
        detail: "You stayed well clear of fatigue. If the set felt easy, the next load can go up." });
    }

    if (ctx.rpe != null) {
      if (ctx.rpe >= 8 && loss <= 10) {
        out.push({ level: "tip", title: "Your RPE and the bar speed disagree",
          detail: `You rated this set RPE ${ctx.rpe}, but speed barely dropped. Either the load was lighter than it felt, or the RPE was high.`,
          actions: ["Rate RPE honestly next time, and go heavier when the set feels easy."] });
      }
      if (ctx.rpe <= 7 && loss >= 20) {
        out.push({ level: "tip", title: "The bar slowed more than the RPE suggests",
          detail: `RPE ${ctx.rpe} but a ${pct(loss)} speed drop. Fatigue was higher than it felt.`,
          actions: ["Lower the RPE target or cap the set by velocity loss."] });
      }
    }

    if (R.length >= 3) {
      const roms = R.map((r) => r.rom);
      const cv = sd(roms) / mean(roms);
      if (cv > 0.08) {
        out.push({ level: "tip", title: `Range of motion varies between reps (${pct(cv * 100)} spread)`,
          detail: "When the start or lockout position changes from rep to rep, the set is harder to repeat and the velocity numbers are less comparable.",
          actions: ["Reset the setup fully between reps (brace, lats, hips).", "Film from the side to compare start and lockout."] });
      }
    }

    if (s.maxDrift >= 0.04) {
      out.push({ level: "warn", title: `The bar drifts ${(s.maxDrift * 100).toFixed(0)} cm from its start point`,
        detail: "Drift means the bar leaves its straight path, which costs leverage and makes the lift less efficient.",
        actions: ["Keep the bar close to the body and the path straight.", "Brace and keep the lats engaged through the whole rep."] });
    }

    const sf = mean(R.map((r) => r.stickingFrac));
    const lr = mean(R.map((r) => r.lockoutRatio));
    const zoneKey = sf < 0.33 ? "bottom" : sf < 0.7 ? "mid" : "top";
    const zone = ZONES[ex] ? ZONES[ex][zoneKey] : zoneKey;
    if (lr < 0.8) {
      out.push({ level: "tip", title: `Weak lockout (top third is ${pct(lr * 100)} of the rep's speed)`,
        detail: "The bar is slowing near the top of the lift, which points to lockout strength.",
        actions: ["Add lockout work, and keep 1 to 2 quality top-range sets per week."],
        workouts: WORK[ex] ? WORK[ex].top : [], stretches: [] });
    }
    if (ZONES[ex]) {
      out.push({ level: "tip", title: `Sticking point ${zone}`,
        detail: `The slowest part of the rep is ${zone}, in the ${zoneKey === "top" ? "top" : zoneKey === "mid" ? "middle" : "bottom"} of the range.`,
        actions: ["Work the sticking point directly for 4 to 6 weeks, then retest the set."],
        workouts: WORK[ex] ? WORK[ex][zoneKey] : [],
        stretches: zoneKey === "bottom" && MOBILITY[ex] ? MOBILITY[ex] : [] });
    }

    if ((ex === "deadlift" || ex === "squat") && ctx.angle !== "front") {
      const lockAngles = R.map((r) => r.lockoutBackDeg).filter((x) => Number.isFinite(x));
      if (lockAngles.length && mean(lockAngles) > 15) {
        out.push({ level: "tip", title: `Not fully upright at lockout (${mean(lockAngles).toFixed(0)} degrees from vertical)`,
          detail: "Finishing with the torso leaning means the hips aren't fully extended at the top.",
          actions: ["Squeeze the glutes at the top and finish the hip extension before the shoulders."] });
      }
    }

    if (ctx.angle === "front") {
      out.push({ level: "info", title: "Front view: joint angles not measured", detail: "Film from the side or 3/4 for technique and angle analysis.", actions: [] });
    } else if (ctx.angle === "three_quarter") {
      out.push({ level: "info", title: "3/4 view: joint angles are approximate", detail: "Velocity and range of motion are reliable from this angle.", actions: [] });
    }

    if (ctx.e1rm) {
      const lo = Math.round(ctx.e1rm * 0.8), hi = Math.round(ctx.e1rm * 0.85);
      out.push({ level: "info", title: `Working range for next block: ${lo} to ${hi} ${ctx.unit}`,
        detail: `Based on your estimated 1RM of about ${Math.round(ctx.e1rm)} ${ctx.unit} from your saved sets. Aim for 3 to 5 reps at a 15 to 20% velocity cap.`,
        actions: [] });
    }

    if (ctx.sameLoad) {
      const d = ((s.bestMeanV - ctx.sameLoad.meanV) / ctx.sameLoad.meanV) * 100;
      const word = d >= 0 ? "faster" : "slower";
      out.push({ level: d >= 3 ? "good" : d <= -5 ? "warn" : "info",
        title: `Same load as ${ctx.sameLoad.date}: ${Math.abs(d).toFixed(0)}% ${word}`,
        detail: `Best mean speed was ${ctx.sameLoad.meanV.toFixed(2)} m/s then and ${s.bestMeanV.toFixed(2)} m/s now.`,
        actions: [] });
    }

    return out;
  }

  const api = {
    G, PLATE_M, NOSE_ANKLE_FRAC, V1RM, SIDE, NOSE, CAMERA, ZONES, WORK,
    smoothKin, findPhases, analyseReps, setSummary, estimate1RM,
    angleDeg, pickSide, classifyAngle, qualityGate, coach, mean, sd,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LiftCore = api;
})(typeof window !== "undefined" ? window : globalThis);
