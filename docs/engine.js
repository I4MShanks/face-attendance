"use strict";
/* Face engine for the browser: the same two models and maths as face.py.
   Input is a 640x480 canvas. Images never leave this page. */
const Engine = (() => {
  const SIZE = 640, FRAME_H = 480, MIN_SCORE = 0.8, OVERLAP = 0.3;
  const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
  let detector, recogniser, loading, listeners = [];

  async function download(url, onBytes) {
    const r = await fetch(url);
    if (!r.ok) throw new Error("The face models couldn't be downloaded. Check your connection, then reload.");
    if (!r.body) return new Uint8Array(await r.arrayBuffer());
    const parts = []; let n = 0;
    for (const reader = r.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); n += value.length; onBytes(value.length);
    }
    const out = new Uint8Array(n); let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  function load(onProgress) {
    if (onProgress) listeners.push(onProgress);
    if (loading) return loading;
    const total = 232589 + 38696353; let got = 0;
    const tick = n => { got += n; const f = Math.min(1, got / total); listeners.forEach(l => l(f)); };
    loading = (async () => {
      ort.env.wasm.wasmPaths = new URL("vendor/", document.baseURI).href;
      ort.env.wasm.numThreads = 1;      // GitHub Pages doesn't allow shared-memory threads
      ort.env.wasm.proxy = true;        // run in a worker so the video stays smooth
      const [d, r] = await Promise.all([download("models/detector.onnx", tick), download("models/recogniser.onnx", tick)]);
      detector = await ort.InferenceSession.create(d, { executionProviders: ["wasm"] });
      recogniser = await ort.InferenceSession.create(r, { executionProviders: ["wasm"] });
    })();
    loading.catch(() => { loading = null; });
    return loading;
  }

  const overlap = (a, b) => {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (w <= 0 || h <= 0) return 0;
    return w * h / (a.w * a.h + b.w * b.h - w * h);
  };

  function headTurn(pts) {   // see head_turn() in face.py
    let [a, b, nose] = pts;
    if (a[0] > b[0]) [a, b] = [b, a];
    const ax = b[0] - a[0], ay = b[1] - a[1], d = ax * ax + ay * ay;
    return d > 1 ? ((nose[0] - (a[0] + b[0]) / 2) * ax + (nose[1] - (a[1] + b[1]) / 2) * ay) / d : 0;
  }

  async function faces(canvas) {
    const px = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, SIZE, FRAME_H).data;
    const plane = SIZE * SIZE, input = new Float32Array(plane * 3);      // blue, green, red; padded below
    for (let i = 0, n = SIZE * FRAME_H; i < n; i++) {
      input[i] = px[i * 4 + 2]; input[i + plane] = px[i * 4 + 1]; input[i + 2 * plane] = px[i * 4];
    }
    const out = await detector.run({ [detector.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]) });
    const found = [];
    for (const s of [8, 16, 32]) {
      const cls = out[`cls_${s}`].data, obj = out[`obj_${s}`].data, box = out[`bbox_${s}`].data, kps = out[`kps_${s}`].data, cols = SIZE / s;
      for (let i = 0; i < cls.length; i++) {
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < MIN_SCORE) continue;
        const c = i % cols, r = Math.floor(i / cols);
        const w = Math.exp(box[i * 4 + 2]) * s, h = Math.exp(box[i * 4 + 3]) * s;
        const pts = [0, 1, 2, 3, 4].map(k => [(kps[i * 10 + 2 * k] + c) * s, (kps[i * 10 + 2 * k + 1] + r) * s]);
        found.push({ score, w, h, x: (c + box[i * 4]) * s - w / 2, y: (r + box[i * 4 + 1]) * s - h / 2, pts });
      }
    }
    found.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const f of found) if (keep.every(k => overlap(k, f) <= OVERLAP)) keep.push(f);
    return keep.sort((a, b) => b.w - a.w).map(f => ({
      canvas, pts: f.pts, width: f.w, turn: headTurn(f.pts), box: [f.x / SIZE, f.y / FRAME_H, f.w / SIZE, f.h / FRAME_H],
      brightness: brightness(px, f),
    }));
  }

  function brightness(px, f) {
    let sum = 0, n = 0;
    for (let y = Math.max(0, f.y | 0); y < Math.min(FRAME_H, f.y + f.h); y += 4)
      for (let x = Math.max(0, f.x | 0); x < Math.min(SIZE, f.x + f.w); x += 4) { const i = (y * SIZE + x) * 4; sum += px[i] + px[i + 1] + px[i + 2]; n += 3; }
    return n ? sum / n : 0;
  }

  const crop = document.createElement("canvas"); crop.width = crop.height = 112;
  const cropCtx = crop.getContext("2d", { willReadFrequently: true });

  async function faceprint(face) {
    // Least-squares rotate + scale + shift that puts the eyes, nose and mouth in standard places
    const mean = p => [0, 1].map(k => p.reduce((t, v) => t + v[k], 0) / 5), s = mean(face.pts), d = mean(TEMPLATE);
    let a = 0, b = 0, n = 0;
    face.pts.forEach((p, i) => {
      const x = p[0] - s[0], y = p[1] - s[1], u = TEMPLATE[i][0] - d[0], v = TEMPLATE[i][1] - d[1];
      a += x * u + y * v; b += x * v - y * u; n += x * x + y * y;
    });
    a /= n; b /= n;
    // canvas pixels are measured from corners and OpenCV's from centres, hence the 0.5 shifts
    const tx = d[0] - a * s[0] + b * s[1], ty = d[1] - b * s[0] - a * s[1];
    cropCtx.setTransform(1, 0, 0, 1, 0, 0); cropCtx.fillStyle = "#000"; cropCtx.fillRect(0, 0, 112, 112);
    cropCtx.setTransform(a, b, -b, a, tx + 0.5 - 0.5 * a + 0.5 * b, ty + 0.5 - 0.5 * b - 0.5 * a);
    cropCtx.imageSmoothingEnabled = true; cropCtx.imageSmoothingQuality = "low";
    cropCtx.drawImage(face.canvas, 0, 0);
    const px = cropCtx.getImageData(0, 0, 112, 112).data, plane = 112 * 112, input = new Float32Array(plane * 3);
    for (let i = 0; i < plane; i++) { input[i] = px[i * 4]; input[i + plane] = px[i * 4 + 1]; input[i + 2 * plane] = px[i * 4 + 2]; }
    const out = await recogniser.run({ [recogniser.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, 112, 112]) });
    return unit(out[recogniser.outputNames[0]].data);
  }

  const dot = (a, b) => { let t = 0; for (let i = 0; i < a.length; i++) t += a[i] * b[i]; return t; };
  const unit = v => { const n = Math.sqrt(dot(v, v)); return Array.from(v, x => x / n); };
  const average = list => unit(list[0].map((_, i) => list.reduce((t, v) => t + v[i], 0) / list.length));
  return { load, faces, faceprint, dot, average };
})();
