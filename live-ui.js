const sweepLimit = 12;
let currentSweep;

function sweepWorker(onProgress) {
  const worker = new Worker("./sweep-worker.js?v=6");
  let pending;
  function answer(error, data) {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(data);
  }
  function wait(timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => answer(new Error("连续扫拍处理超时。")), timeout);
      pending = { resolve, reject, timer };
    });
  }
  function send(input, buffers, timeout) {
    const done = wait(timeout);
    try { worker.postMessage(input, buffers); }
    catch (error) { answer(error); }
    return done;
  }
  worker.onerror = event => answer(new Error(event.message || "无法启动扫拍后台。"));
  worker.onmessageerror = () => answer(new Error("浏览器无法读取扫拍结果。"));
  worker.onmessage = ({ data }) => {
    if (data.phase) onProgress(data.phase, data.done, data.total);
    else if (data.error) answer(Object.assign(new Error(data.error.message), data.error));
    else answer(null, data.frame || data.result);
  };
  return {
    ready: wait(48000),
    frame: (image, finish) => send({ image, finish }, [image.data.buffer], 10000),
    finish: frames => send({ frames }, frames.map(frame => frame.data.buffer), 60000),
    stop() {
      worker.terminate();
      answer(new Error("扫拍已结束。"));
    },
  };
}

async function compatibilitySweep(report) {
  const { engine } = await loadCompatibleEngine(report);
  if (!globalThis.CameraSweep) await loadScript("./sweep.js?v=6");
  const sweep = new CameraSweep(engine);
  let released = false;
  function release() {
    if (!released) sweep.release();
    released = true;
  }
  return {
    frame: (image, finish) => sweep.frame(image, finish),
    finish(frames) {
      release();
      return finishCameraSweep(engine, frames, report, () => new Promise(resolve => setTimeout(resolve, 0)));
    },
    stop: release,
  };
}

function sampleCanvas(width, height, limit) {
  const target = document.createElement("canvas");
  const scale = Math.min(1, limit / Math.max(width, height));
  target.width = Math.round(width * scale);
  target.height = Math.round(height * scale);
  return target;
}

function pixelData(canvas, ctx) {
  const { width, height, data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width, height, data };
}

function renderSweep(session, frame) {
  const view = $("sweep-preview"), preview = frame.preview;
  const layer = { image: session.latest, position: frame.position };
  if (frame.keep) layer.image = sampleCanvas(preview.width, preview.height, Infinity);
  layer.image.getContext("2d").putImageData(new ImageData(preview.data, preview.width, preview.height), 0, 0);
  if (frame.keep) session.layers.push(layer);
  const all = frame.keep ? session.layers : [...session.layers, layer];
  const left = Math.min(...all.map(({ position }) => position[0]));
  const top = Math.min(...all.map(({ position }) => position[1]));
  const spanX = Math.max(...all.map(({ position }) => position[0])) - left + preview.width;
  const spanY = Math.max(...all.map(({ position }) => position[1])) - top + preview.height;
  const scale = Math.min((view.width - 24) / spanX, (view.height - 20) / spanY);
  const x = (view.width - spanX * scale) / 2, y = (view.height - spanY * scale) / 2;
  const ctx = view.getContext("2d");
  ctx.clearRect(0, 0, view.width, view.height);
  // 重叠处留住已经扫过的画面，减少预览里的闪动。
  ctx.globalCompositeOperation = "destination-over";
  for (const { image, position } of all) {
    ctx.drawImage(image, x + (position[0] - left) * scale, y + (position[1] - top) * scale,
      preview.width * scale, preview.height * scale);
  }
}

function endSweep() {
  const session = currentSweep;
  if (!session) return;
  currentSweep = undefined;
  sweepActive = false;
  if (session.callback !== undefined) {
    const video = $("video");
    if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(session.callback);
    else cancelAnimationFrame(session.callback);
  }
  session.bridge?.stop();
  $("camera-panel").classList.remove("scanning");
  $("photo-title").textContent = "待拼接照片";
  $("count").hidden = false;
  $("still-controls").hidden = false;
  $("sweep-view").hidden = true;
  $("start-sweep").hidden = false;
  $("take").hidden = false;
  $("finish-sweep").hidden = true;
  $("finish-sweep").disabled = true;
  $("sweep-hint").textContent = "按「开始扫拍」，站在原地缓慢向左或向右转动。";
  $("progress").hidden = true;
  controls();
}

function sweepError(session, error, stage) {
  if (session !== currentSweep) return;
  endSweep();
  showError("连续扫拍未能完成，展开错误详情可以看到原因。", stage, error);
}

async function completeSweep(session) {
  if (session.frames.length < 2) {
    session.finish = false;
    $("sweep-hint").textContent = "继续向一侧转动，扫到新的画面后再完成。";
    scheduleSweep(session);
    return;
  }
  $("finish-sweep").disabled = true;
  $("sweep-hint").textContent = "扫拍已结束，正在融合高清全景…";
  $("progress").hidden = false;
  $("progress").value = 65;
  let result;
  try {
    result = await session.bridge.finish(session.frames);
  } catch (error) {
    sweepError(session, error, "合成扫拍全景");
    return;
  }
  if (session !== currentSweep) return;
  const count = session.frames.length;
  endSweep();
  closeCamera();
  try { await showPanorama(result, `由扫拍自动选出的 ${count} 帧合成。`); }
  catch (error) { showError("全景已合成，但 JPG 导出失败。", "导出 JPG", error); }
}

function scheduleSweep(session) {
  const video = $("video");
  const onFrame = async now => {
    session.callback = undefined;
    if (session !== currentSweep) return;
    if (video.readyState < 2 || (!session.finish && now - session.last < 75)) {
      scheduleSweep(session);
      return;
    }
    if (video.videoWidth !== session.width || video.videoHeight !== session.height) {
      if (session.finish) await completeSweep(session);
      else {
        $("sweep-hint").textContent = "请把手机转回扫拍开始时的方向";
        scheduleSweep(session);
      }
      return;
    }
    session.last = now;
    try {
      // 先保存同一时刻的画面，只在跟踪器选中时读取大图。
      const { full, raw, small, track } = session;
      raw.drawImage(video, 0, 0, full.width, full.height);
      track.drawImage(full, 0, 0, small.width, small.height);
      const frame = await session.bridge.frame(pixelData(small, track), session.finish);
      if (session !== currentSweep) return;
      if (frame.keep) {
        session.frames.push({ ...pixelData(full, raw), position: frame.position,
          sampleWidth: small.width, sampleHeight: small.height });
        $("sweep-count").textContent = `${session.frames.length} 帧`;
      }
      if (frame.preview) renderSweep(session, frame);
      $("sweep-hint").textContent = frame.hint;
      $("finish-sweep").disabled = session.frames.length < 2;
      if (session.finish || session.frames.length >= sweepLimit) await completeSweep(session);
      else scheduleSweep(session);
    } catch (error) { sweepError(session, error, "跟踪相机画面"); }
  };
  session.callback = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(onFrame) : requestAnimationFrame(onFrame);
}

$("start-sweep").addEventListener("click", async () => {
  const video = $("video"), width = video.videoWidth, height = video.videoHeight;
  if (!width || !height || currentSweep) return;
  let stage = "启动连续扫拍";
  const small = sampleCanvas(width, height, 320);
  const full = sampleCanvas(width, height, 1240);
  const session = { width, height, full, small, last: -Infinity, frames: [], layers: [],
    raw: full.getContext("2d"), track: small.getContext("2d", { willReadFrequently: true }),
    latest: sampleCanvas(small.width, small.height, Infinity) };
  currentSweep = session;
  sweepActive = true;
  controls();
  resetResult();
  $("sweep-count").textContent = "0 帧";
  const view = $("sweep-preview");
  view.getContext("2d").clearRect(0, 0, view.width, view.height);
  $("camera-panel").classList.add("scanning");
  $("photo-title").textContent = "连续扫拍";
  $("count").hidden = true;
  $("still-controls").hidden = true;
  $("sweep-view").hidden = false;
  $("start-sweep").hidden = true;
  $("take").hidden = true;
  $("finish-sweep").hidden = false;
  $("sweep-hint").textContent = "正在启动扫拍，请先稳住手机。";
  const progress = (phase, done, total) => {
    if (session === currentSweep) stage = reportStage(phase, done, total);
  };
  try {
    try {
      session.bridge = sweepWorker(progress);
      await session.bridge.ready;
    } catch (error) {
      if (session !== currentSweep) return;
      session.bridge?.stop();
      $("sweep-hint").textContent = "正在启动兼容模式，请先稳住手机。";
      session.bridge = await compatibilitySweep(progress);
    }
    if (session !== currentSweep) {
      session.bridge.stop();
      return;
    }
    message("");
    $("sweep-hint").textContent = "慢慢向左或向右转动手机。";
    scheduleSweep(session);
  } catch (error) { sweepError(session, error, stage); }
});

$("finish-sweep").addEventListener("click", () => {
  if (currentSweep) {
    currentSweep.finish = true;
    $("finish-sweep").disabled = true;
  }
});
window.addEventListener("panorama-camera-closed", endSweep);
