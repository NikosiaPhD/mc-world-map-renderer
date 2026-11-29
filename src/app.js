import { parseRegionFilename, REGION_PIXELS } from "./lib/region.js";

/** Fixed on-screen canvas size (CSS pixels ≈ backing store). */
const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 640;
/** Soft cap for full-res export canvas (browser limit varies). */
const EXPORT_MAX_EDGE = 16384;
const CHUNK_BASE = 16;
const MAX_USER_ZOOM = 64;

function imageDataToPngBlob(imageData) {
  const canvas = document.createElement("canvas");
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext("2d").putImageData(imageData, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("PNG encode failed"))),
      "image/png",
    );
  });
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

const els = {
  pickBtn: document.getElementById("pick-folder"),
  fileInput: document.getElementById("folder-input"),
  exportBtn: document.getElementById("export-png"),
  resetViewBtn: document.getElementById("reset-view"),
  optAxes: document.getElementById("opt-axes"),
  optGridStep: document.getElementById("opt-grid-step"),
  progress: document.getElementById("progress"),
  progressFill: document.getElementById("progress-fill"),
  status: document.getElementById("status"),
  meta: document.getElementById("meta"),
  canvas: document.getElementById("map-canvas"),
  stage: document.getElementById("stage"),
};

/**
 * @type {Map<string, {
 *   blob: Blob,
 *   url: string,
 *   regionX: number,
 *   regionZ: number,
 *   bitmap: ImageBitmap,
 * }>}
 */
const tiles = new Map();

let minRX = 0;
let maxRX = 0;
let minRZ = 0;
let maxRZ = 0;
let mapW = 0;
let mapH = 0;

/** Default fit (map letterboxed in view). */
let fitScale = 1;
let fitOffsetX = 0;
let fitOffsetY = 0;

/**
 * Camera: screen = offset + worldPixel * scale
 * Reset restores fitScale / fitOffset.
 */
let camScale = 1;
let camX = 0;
let camY = 0;

let busy = false;
let jobId = 0;
/** @type {number[]} */
let tileDurationsMs = [];

let dragging = false;
let dragLastX = 0;
let dragLastY = 0;

els.canvas.width = VIEW_WIDTH;
els.canvas.height = VIEW_HEIGHT;

const ctx = els.canvas.getContext("2d");
ctx.imageSmoothingEnabled = false;

function tileKey(x, z) {
  return `${x},${z}`;
}

function setStatus(text) {
  els.status.textContent = text;
}

function setProgress(done, total) {
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  els.progress.value = pct;
  els.progressFill.style.width = `${pct}%`;
  els.progress.setAttribute("aria-valuenow", String(pct));
}

function clearTiles() {
  for (const t of tiles.values()) {
    URL.revokeObjectURL(t.url);
    t.bitmap?.close();
  }
  tiles.clear();
}

function computeFitFromRegions(files) {
  minRX = Math.min(...files.map((f) => f.x));
  maxRX = Math.max(...files.map((f) => f.x));
  minRZ = Math.min(...files.map((f) => f.z));
  maxRZ = Math.max(...files.map((f) => f.z));

  const cols = maxRX - minRX + 1;
  const rows = maxRZ - minRZ + 1;
  mapW = cols * REGION_PIXELS;
  mapH = rows * REGION_PIXELS;

  fitScale = Math.min(VIEW_WIDTH / mapW, VIEW_HEIGHT / mapH);
  const drawnW = mapW * fitScale;
  const drawnH = mapH * fitScale;
  fitOffsetX = (VIEW_WIDTH - drawnW) / 2;
  fitOffsetY = (VIEW_HEIGHT - drawnH) / 2;

  resetCamera();
  return { cols, rows };
}

function resetCamera() {
  camScale = fitScale;
  camX = fitOffsetX;
  camY = fitOffsetY;
}

/**
 * Keep the map on-screen: when zoomed in, clamp to edges; when the map is
 * smaller than the view, keep it fully inside the canvas.
 */
function clampCamera() {
  if (!mapW || !mapH || !camScale) return;
  const drawnW = mapW * camScale;
  const drawnH = mapH * camScale;

  if (drawnW >= VIEW_WIDTH) {
    camX = Math.min(0, Math.max(VIEW_WIDTH - drawnW, camX));
  } else {
    camX = Math.min(VIEW_WIDTH - drawnW, Math.max(0, camX));
  }

  if (drawnH >= VIEW_HEIGHT) {
    camY = Math.min(0, Math.max(VIEW_HEIGHT - drawnH, camY));
  } else {
    camY = Math.min(VIEW_HEIGHT - drawnH, Math.max(0, camY));
  }
}

/** Map pixel (origin = NW corner of region bounds) → canvas. */
function worldToScreen(wx, wz) {
  return {
    x: camX + wx * camScale,
    y: camY + wz * camScale,
  };
}

function canvasPointFromEvent(e) {
  const rect = els.canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) * VIEW_WIDTH) / rect.width,
    y: ((e.clientY - rect.top) * VIEW_HEIGHT) / rect.height,
  };
}

function zoomAt(screenX, screenY, factor) {
  if (!mapW || !mapH) return;
  // Do not allow zooming out past the original fit.
  const next = Math.min(
    MAX_USER_ZOOM * fitScale,
    Math.max(fitScale, camScale * factor),
  );
  if (next === camScale) return;
  const wx = (screenX - camX) / camScale;
  const wz = (screenY - camY) / camScale;
  camScale = next;
  camX = screenX - wx * camScale;
  camY = screenY - wz * camScale;
  clampCamera();
  redraw();
  updateMeta();
}

function gridStepBlocks() {
  const n = Number(els.optGridStep.value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n) * CHUNK_BASE;
}

function clearView() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, VIEW_WIDTH, VIEW_HEIGHT);
}

function updateMeta() {
  if (!mapW) {
    els.meta.textContent = "";
    return;
  }
  const cols = maxRX - minRX + 1;
  const rows = maxRZ - minRZ + 1;
  const zoomVsFit = camScale / fitScale;
  const zoomPct = (zoomVsFit * 100).toFixed(zoomVsFit < 0.1 ? 2 : 0);
  els.meta.textContent =
    `${cols}×${rows} regions · map ${mapW}×${mapH} px · ` +
    `zoom ${zoomPct}% of fit · regions (${minRX}…${maxRX}, ${minRZ}…${maxRZ})`;
}

function paintTile(regionX, regionZ, bitmap) {
  const worldX = (regionX - minRX) * REGION_PIXELS;
  const worldZ = (regionZ - minRZ) * REGION_PIXELS;
  const { x: dx, y: dy } = worldToScreen(worldX, worldZ);
  const dw = REGION_PIXELS * camScale;
  const dh = REGION_PIXELS * camScale;
  // Skip tiles fully outside the view.
  if (dx + dw < 0 || dy + dh < 0 || dx > VIEW_WIDTH || dy > VIEW_HEIGHT) return;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(bitmap, dx, dy, dw, dh);
}

function drawOverlays(targetCtx, scale, offsetX, offsetY, width, height) {
  const showAxes = els.optAxes.checked;
  const gridBlocks = gridStepBlocks();
  if (!showAxes && gridBlocks <= 0) return;

  // World block (0,0) → map pixel relative to NW corner of assembled map.
  const originPx = -minRX * REGION_PIXELS;
  const originPz = -minRZ * REGION_PIXELS;

  targetCtx.save();
  targetCtx.imageSmoothingEnabled = false;

  if (gridBlocks > 0) {
    const spacing = gridBlocks * scale;
    // Avoid flooding the canvas when zoomed far out.
    if (spacing >= 3) {
      targetCtx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      targetCtx.lineWidth = 1;
      targetCtx.beginPath();
      const startX = Math.ceil(-offsetX / scale / gridBlocks) * gridBlocks;
      const startZ = Math.ceil(-offsetY / scale / gridBlocks) * gridBlocks;
      for (let wx = startX; wx <= mapW + gridBlocks; wx += gridBlocks) {
        const x = offsetX + wx * scale;
        if (x < -1 || x > width + 1) continue;
        targetCtx.moveTo(Math.round(x) + 0.5, 0);
        targetCtx.lineTo(Math.round(x) + 0.5, height);
      }
      for (let wz = startZ; wz <= mapH + gridBlocks; wz += gridBlocks) {
        const y = offsetY + wz * scale;
        if (y < -1 || y > height + 1) continue;
        targetCtx.moveTo(0, Math.round(y) + 0.5);
        targetCtx.lineTo(width, Math.round(y) + 0.5);
      }
      targetCtx.stroke();
    }
  }

  if (showAxes) {
    targetCtx.strokeStyle = "rgba(0, 0, 0, 0.95)";
    targetCtx.lineWidth = Math.max(1, Math.min(3, scale));

    if (originPx >= 0 && originPx <= mapW) {
      const x = offsetX + originPx * scale;
      if (x >= -2 && x <= width + 2) {
        targetCtx.beginPath();
        targetCtx.moveTo(Math.round(x) + 0.5, 0);
        targetCtx.lineTo(Math.round(x) + 0.5, height);
        targetCtx.stroke();
      }
    }

    if (originPz >= 0 && originPz <= mapH) {
      const y = offsetY + originPz * scale;
      if (y >= -2 && y <= height + 2) {
        targetCtx.beginPath();
        targetCtx.moveTo(0, Math.round(y) + 0.5);
        targetCtx.lineTo(width, Math.round(y) + 0.5);
        targetCtx.stroke();
      }
    }
  }

  targetCtx.restore();
}

function redraw() {
  clearView();
  for (const t of tiles.values()) {
    if (t.bitmap) paintTile(t.regionX, t.regionZ, t.bitmap);
  }
  if (mapW > 0) {
    drawOverlays(ctx, camScale, camX, camY, VIEW_WIDTH, VIEW_HEIGHT);
  }
}

function collectRegionFiles(fileList) {
  const out = [];
  for (const file of fileList) {
    const base = file.name.split(/[/\\]/).pop();
    const parsed = parseRegionFilename(base);
    if (!parsed) continue;
    out.push({ ...parsed, file });
  }
  out.sort((a, b) => a.z - b.z || a.x - b.x);
  return out;
}

function etaSuffix(done, total) {
  if (done === 0 || tileDurationsMs.length === 0) return "";
  const avg =
    tileDurationsMs.reduce((a, b) => a + b, 0) / tileDurationsMs.length;
  const remaining = (total - done) * avg;
  return ` · ETA ${formatDuration(remaining)}`;
}

async function processRegions(files) {
  const myJob = ++jobId;
  busy = true;
  els.pickBtn.disabled = true;
  els.exportBtn.disabled = true;
  clearTiles();
  tileDurationsMs = [];

  if (!files.length) {
    setStatus("No .mca region files found in that folder.");
    setProgress(0, 0);
    mapW = mapH = 0;
    clearView();
    updateMeta();
    busy = false;
    els.pickBtn.disabled = false;
    return;
  }

  const { cols, rows } = computeFitFromRegions(files);
  redraw();
  updateMeta();
  setProgress(0, files.length);
  setStatus(
    `Fitting ${cols}×${rows} regions (${mapW}×${mapH} px) into ${VIEW_WIDTH}×${VIEW_HEIGHT} view…`,
  );

  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
  });

  const processOne = (fileEntry, id) =>
    new Promise(async (resolve) => {
      const buffer = await fileEntry.file.arrayBuffer();
      const onMessage = (event) => {
        if (event.data.id !== id) return;
        worker.removeEventListener("message", onMessage);
        resolve(event.data);
      };
      worker.addEventListener("message", onMessage);
      worker.postMessage(
        {
          id,
          buffer,
          regionX: fileEntry.x,
          regionZ: fileEntry.z,
          name: fileEntry.name,
        },
        [buffer],
      );
    });

  let skipped = 0;

  try {
    for (let i = 0; i < files.length; i++) {
      if (myJob !== jobId) break;
      const fileEntry = files[i];
      const started = performance.now();
      setStatus(
        `Rendering ${fileEntry.name} (${i + 1} / ${files.length})${etaSuffix(i, files.length)}…`,
      );

      const result = await processOne(fileEntry, i);
      if (myJob !== jobId) break;

      const elapsed = performance.now() - started;
      tileDurationsMs.push(elapsed);

      if (!result.ok) {
        skipped += 1;
        console.warn(fileEntry.name, result.error);
        setProgress(i + 1, files.length);
        setStatus(
          `Could not read ${fileEntry.name} (${i + 1} / ${files.length})${etaSuffix(i + 1, files.length)}…`,
        );
        continue;
      }

      const pixels =
        result.pixels instanceof Uint8ClampedArray
          ? result.pixels
          : new Uint8ClampedArray(result.pixels);
      const imageData = new ImageData(pixels, result.width, result.height);
      const blob = await imageDataToPngBlob(imageData);
      const url = URL.createObjectURL(blob);
      const bitmap = await createImageBitmap(imageData);

      tiles.set(tileKey(result.regionX, result.regionZ), {
        blob,
        url,
        regionX: result.regionX,
        regionZ: result.regionZ,
        bitmap,
      });

      redraw();

      setProgress(i + 1, files.length);
      setStatus(
        `Rendered ${fileEntry.name} (${i + 1} / ${files.length})${etaSuffix(i + 1, files.length)}…`,
      );
      await new Promise((r) => requestAnimationFrame(() => r()));
    }

    if (myJob === jobId) {
      const done = tiles.size;
      const totalMs = tileDurationsMs.reduce((a, b) => a + b, 0);
      if (!done) {
        setStatus(
          skipped
            ? `No readable regions (${skipped} file${skipped === 1 ? "" : "s"} failed).`
            : "No readable chunks were found in those region files.",
        );
      } else {
        const skipNote = skipped
          ? ` · ${skipped} skipped`
          : "";
        setStatus(
          `Done — ${done} tile${done === 1 ? "" : "s"} in ${formatDuration(totalMs)}${skipNote}.`,
        );
      }
      els.exportBtn.disabled = done === 0;
    }
  } finally {
    worker.terminate();
    if (myJob === jobId) {
      busy = false;
      els.pickBtn.disabled = false;
    }
  }
}

async function onFolderPicked(fileList) {
  await processRegions(collectRegionFiles(fileList));
}

els.pickBtn.addEventListener("click", async () => {
  if (busy) return;

  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker({ mode: "read" });
      const collected = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== "file") continue;
        const parsed = parseRegionFilename(name);
        if (!parsed) continue;
        const file = await handle.getFile();
        collected.push({ ...parsed, file });
      }
      collected.sort((a, b) => a.z - b.z || a.x - b.x);
      await processRegions(collected);
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
      console.warn("Directory picker failed, falling back to input", err);
    }
  }

  els.fileInput.click();
});

els.fileInput.addEventListener("change", () => {
  if (!els.fileInput.files?.length) return;
  onFolderPicked(els.fileInput.files);
  els.fileInput.value = "";
});

els.exportBtn.addEventListener("click", async () => {
  if (!tiles.size) return;
  els.exportBtn.disabled = true;
  setStatus("Merging full-resolution tiles into one PNG…");

  try {
    if (mapW > EXPORT_MAX_EDGE || mapH > EXPORT_MAX_EDGE) {
      throw new Error(
        `Full map is ${mapW}×${mapH} px — too large to export as one PNG (max edge ${EXPORT_MAX_EDGE}).`,
      );
    }

    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = mapW;
    exportCanvas.height = mapH;
    const exportCtx = exportCanvas.getContext("2d");
    exportCtx.imageSmoothingEnabled = false;
    exportCtx.fillStyle = "#000";
    exportCtx.fillRect(0, 0, mapW, mapH);

    for (const t of tiles.values()) {
      const dx = (t.regionX - minRX) * REGION_PIXELS;
      const dy = (t.regionZ - minRZ) * REGION_PIXELS;
      exportCtx.drawImage(t.bitmap, dx, dy);
    }
    drawOverlays(exportCtx, 1, 0, 0, mapW, mapH);

    const blob = await new Promise((resolve, reject) => {
      exportCanvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Export failed"))),
        "image/png",
      );
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "map.png";
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(`Exported map.png (${mapW}×${mapH}).`);
  } catch (err) {
    setStatus(err?.message || "Export failed.");
  } finally {
    els.exportBtn.disabled = false;
  }
});

els.resetViewBtn.addEventListener("click", () => {
  resetCamera();
  redraw();
  updateMeta();
});

els.optAxes.addEventListener("change", () => redraw());
els.optGridStep.addEventListener("input", () => redraw());
els.optGridStep.addEventListener("change", () => {
  const n = Number(els.optGridStep.value);
  if (!Number.isFinite(n) || n < 0) els.optGridStep.value = "0";
  else els.optGridStep.value = String(Math.min(64, Math.floor(n)));
  redraw();
});

els.canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const p = canvasPointFromEvent(e);
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(p.x, p.y, factor);
  },
  { passive: false },
);

els.canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  dragging = true;
  const p = canvasPointFromEvent(e);
  dragLastX = p.x;
  dragLastY = p.y;
  els.canvas.setPointerCapture(e.pointerId);
  els.canvas.classList.add("is-dragging");
});

els.canvas.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  const p = canvasPointFromEvent(e);
  const dx = p.x - dragLastX;
  const dy = p.y - dragLastY;
  dragLastX = p.x;
  dragLastY = p.y;
  camX += dx;
  camY += dy;
  clampCamera();
  redraw();
});

function endDrag(e) {
  if (!dragging) return;
  dragging = false;
  els.canvas.classList.remove("is-dragging");
  try {
    els.canvas.releasePointerCapture(e.pointerId);
  } catch {
    /* already released */
  }
}

els.canvas.addEventListener("pointerup", endDrag);
els.canvas.addEventListener("pointercancel", endDrag);

clearView();
setStatus("Pick the region folder inside your world save.");
setProgress(0, 0);
