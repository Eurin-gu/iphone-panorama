const $ = id => document.getElementById(id);
const photos = [];
const limit = 10;
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { willReadFrequently: true });
let busy = false, stream, outputURL, outputFile;
let sweepActive = false;
let thumbnails = Promise.resolve();
let compatibleEngine;
const stages = {
  download: ["下载拼接引擎", "正在下载拼接引擎…"],
  mirror: ["下载备用引擎", "本站下载失败，正在从备用地址加载…"],
  initialize: ["初始化拼接引擎", "正在初始化拼接引擎…"],
  retry: ["补找未对齐照片的特征", "正在补找未对齐照片的特征…"],
  detect: ["提取特征", 12, 23],
  match: ["对齐照片", 35, 40],
  refine: ["微调扫拍帧", 65, 10],
  blend: ["融合全景", 75, 24],
};

function message(text, error = false) {
  $("status").textContent = text;
  $("status").dataset.error = error;
  if (!error) {
    $("error-details").hidden = true;
    $("error-details").open = false;
    $("error-log").value = "";
  }
}

function showError(text, stage, error) {
  message(text, true);
  const reason = String(error?.message || error || "浏览器未提供更多信息")
    .replace(/(?:blob:)?(?:https?|file):\/\/[^\s)]+/gi, "[地址已省略]")
    .slice(0, 600);
  $("error-log").value = `步骤：${error?.stage || stage}\n已选照片：${photos.length} 张\n错误：${error?.name || "Error"} · ${reason}\n网页版本：10`;
  $("copy-status").textContent = "";
  $("error-details").hidden = false;
}

$("copy-error").addEventListener("click", async () => {
  const log = $("error-log");
  try {
    await navigator.clipboard.writeText(log.value);
    $("copy-status").textContent = "已复制";
  } catch {
    log.focus();
    log.select();
    $("copy-status").textContent = "已选中，请手动复制";
  }
});

function controls() {
  const locked = busy || sweepActive;
  $("stitch").disabled = locked || photos.length < 2;
  $("clear").disabled = locked || photos.length === 0;
  $("pick").disabled = locked || photos.length >= limit;
  $("open-camera").disabled = locked;
  $("take").disabled = locked || photos.length >= limit;
  $("start-sweep").disabled = locked || !stream;
  for (const button of $("photos").querySelectorAll("button")) button.disabled = locked;
}

function renderPhotos() {
  $("photos").replaceChildren(...photos.map(({ thumb }, i) => {
    const item = document.createElement("li");
    const image = new Image();
    if (thumb) image.src = thumb;
    image.alt = `照片 ${i + 1}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", `移除照片 ${i + 1}`);
    const icon = document.createElement("span");
    icon.textContent = "×";
    icon.setAttribute("aria-hidden", "true");
    remove.append(icon);
    remove.addEventListener("click", () => {
      releasePhoto(photos.splice(i, 1)[0]);
      resetResult();
      renderPhotos();
      message("");
    });
    item.append(image, remove);
    return item;
  }));
  $("empty").hidden = photos.length > 0;
  $("photos").hidden = photos.length === 0;
  $("count").textContent = `${photos.length} 张`;
  controls();
}

function resetResult() {
  if (outputURL) URL.revokeObjectURL(outputURL);
  outputURL = outputFile = undefined;
  $("result").hidden = true;
  $("panorama").removeAttribute("src");
  $("download").removeAttribute("href");
}

function addPhotos(files) {
  const available = limit - photos.length;
  resetResult();
  for (const file of files.slice(0, available)) {
    const type = /\.(heic|heif)$/i.exec(file.name)?.[1];
    const readable = !file.type && type ? file.slice(0, file.size, `image/${type.toLowerCase()}`) : file;
    const photo = { file, url: URL.createObjectURL(readable) };
    photos.push(photo);
    thumbnails = thumbnails.then(() => makeThumbnail(photo));
  }
  renderPhotos();
  if (files.length > available || photos.length === limit) message(`每组最多 ${limit} 张照片。`);
  else message("");
}

async function makeThumbnail(photo) {
  if (!photos.includes(photo)) return;
  const image = new Image();
  image.src = photo.url;
  try {
    await image.decode();
    const small = document.createElement("canvas");
    const scale = Math.min(1, 192 / Math.max(image.naturalWidth, image.naturalHeight));
    small.width = Math.max(1, Math.round(image.naturalWidth * scale));
    small.height = Math.max(1, Math.round(image.naturalHeight * scale));
    small.getContext("2d").drawImage(image, 0, 0, small.width, small.height);
    const preview = await jpg(small);
    if (photos.includes(photo)) {
      photo.thumb = URL.createObjectURL(preview);
      renderPhotos();
    }
  } catch {
    // 读不出的文件由拼接时的提示说明。
  } finally {
    image.removeAttribute("src");
  }
}

function releasePhoto({ url, thumb }) {
  URL.revokeObjectURL(url);
  if (thumb) URL.revokeObjectURL(thumb);
}

for (const id of ["input", "capture-input"]) {
  $(id).addEventListener("change", event => {
    const files = [...event.target.files];
    if (files.length) addPhotos(files);
    event.target.value = "";
  });
}
$("pick").addEventListener("click", () => $("input").click());
$("clear").addEventListener("click", () => {
  photos.splice(0).forEach(releasePhoto);
  resetResult();
  renderPhotos();
  message("");
});

function closeCamera() {
  const wasOpen = !!stream;
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  $("video").srcObject = null;
  $("camera-panel").hidden = true;
  if (wasOpen) window.dispatchEvent(new Event("panorama-camera-closed"));
  controls();
}

$("open-camera").addEventListener("click", async () => {
  if (stream) return $("start-sweep").focus();
  if (!navigator.mediaDevices?.getUserMedia) return $("capture-input").click();
  $("open-camera").disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    $("video").srcObject = stream;
    $("camera-panel").hidden = false;
    await $("video").play();
    message("");
  } catch (error) {
    closeCamera();
    const text = error.name === "NotAllowedError"
      ? "相机权限被拒绝。请在 Safari 允许相机权限，或从相册选图。"
      : "无法打开后摄。你可以先从相册选图。";
    showError(text, "打开相机", error);
  } finally { controls(); }
});

$("close-camera").addEventListener("click", closeCamera);
window.addEventListener("pagehide", closeCamera);

function draw(image, width, height, longSide = 1440) {
  const scale = Math.min(1, longSide / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

function jpg(target) {
  return new Promise((resolve, reject) => {
    target.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法生成 JPG。")), "image/jpeg", 0.91);
  });
}

async function showPanorama({ width, height, data }, summary) {
  resetResult();
  canvas.width = width;
  canvas.height = height;
  // JPG 需要实色，透明区域导出为黑色。
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  context.putImageData(new ImageData(data, width, height), 0, 0);
  const blob = await jpg(canvas);
  outputURL = URL.createObjectURL(blob);
  outputFile = new File([blob], `全景图-${Date.now()}.jpg`, { type: blob.type });
  $("panorama").src = outputURL;
  $("download").href = outputURL;
  $("download").download = outputFile.name;
  $("share").hidden = !navigator.canShare?.({ files: [outputFile] });
  $("dimensions").textContent = `${width} × ${height}`;
  $("used").textContent = summary;
  $("result").hidden = false;
  $("result-title").focus();
  canvas.width = canvas.height = 1;
  message("");
}

$("take").addEventListener("click", async () => {
  const video = $("video");
  if (!video.videoWidth || video.readyState < 2) return;
  $("take").disabled = true;
  try {
    draw(video, video.videoWidth, video.videoHeight);
    const blob = await jpg(canvas);
    addPhotos([new File([blob], `拍摄-${photos.length + 1}.jpg`, { type: blob.type })]);
    if (photos.length < limit) message(`已拍 ${photos.length} 张。转动一点再拍下一张。`);
  } catch (error) { showError("这张照片没能保存，请再拍一次。", "从取景画面拍照", error); }
  finally { controls(); }
});

function reportStage(phase, done, total) {
  const [label, start, span] = stages[phase];
  if (span) {
    $("progress").value = start + span * done / total;
    message(`${label} ${done}/${total}`);
  } else message(start);
  return label;
}

function runWorker(images) {
  return new Promise((resolve, reject) => {
    let worker, stage = "打开后台拼接", submitted = false;
    try { worker = new Worker("./worker.js?v=10"); }
    catch (error) {
      reject(Object.assign(new Error(`worker.js：${error.message}`), { stage, startup: true }));
      return;
    }
    const timer = setTimeout(() => fail(new Error("后台拼接引擎启动超时。")), 48000);
    function finish() {
      clearTimeout(timer);
      worker.terminate();
    }
    function fail(error) {
      finish();
      reject(Object.assign(error, { stage, startup: !submitted }));
    }
    worker.onerror = event => {
      const error = new Error(`worker.js：${event.message || "浏览器未能加载或运行后台拼接。"}`);
      fail(error);
    };
    worker.onmessageerror = () => fail(new Error("浏览器未能读取拼接模块返回的数据。"));
    worker.onmessage = ({ data }) => {
      if (data.result || data.error) {
        if (data.error) {
          const error = new Error(data.error.message);
          error.name = data.error.name;
          fail(error);
        } else {
          finish();
          resolve(data.result);
        }
      } else if (data.stage === "ready") {
        clearTimeout(timer);
        stage = "传入照片";
        message("正在传入照片…");
        try {
          worker.postMessage(images, images.map(image => image.data.buffer));
          submitted = true;
        }
        catch (error) { fail(error); }
      } else {
        stage = reportStage(data.stage, data.done, data.total);
      }
    };
  });
}

function loadScript(path) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = path;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`${path.split("?")[0]} 加载失败。`));
    document.head.append(script);
  });
}

async function loadCompatibleEngine(report) {
  if (!compatibleEngine) {
    const { engine } = await loadPanoramaEngine(async () => {
      await loadScript("./vendor/opencv.js?v=3");
      if (!globalThis.stitchPanorama) await loadScript("./stitch.js?v=10");
    }, report);
    compatibleEngine = engine;
  }
  return { engine: compatibleEngine };
}

async function runPanorama(images) {
  try { return { result: await runWorker(images), compatible: false }; }
  catch (error) {
    if (!error.startup) throw error;
    const backgroundError = error;
    let stage = "兼容模式";
    message("后台拼接未能启动，正在切换兼容模式…");
    const report = (phase, done, total) => { stage = reportStage(phase, done, total); };
    try {
      const { engine } = await loadCompatibleEngine(report);
      const pause = () => new Promise(resolve => setTimeout(resolve, 0));
      await pause();
      return { result: await stitchPanorama(engine, images, report, pause), compatible: true };
    } catch (error) {
      if (error.message?.startsWith("找不到能对齐的照片")) throw Object.assign(error, { stage });
      throw Object.assign(new Error(`${error.message} 后台：${backgroundError.stage} · ${backgroundError.message}`), {
        stage: `兼容模式 / ${stage}`,
        hint: "兼容模式也未能完成。请展开错误详情查看原因。",
      });
    }
  }
}

$("stitch").addEventListener("click", async () => {
  busy = true;
  controls();
  closeCamera();
  resetResult();
  const progress = $("progress");
  progress.value = 0;
  progress.hidden = false;
  let stage = "读取照片";
  try {
    message("准备读取照片…");
    await thumbnails;
    const images = [];
    for (const { file, url } of photos) {
      stage = `读取第 ${images.length + 1}/${photos.length} 张照片`;
      message(stage);
      const image = new Image();
      image.src = url;
      try { await image.decode(); }
      catch (error) {
        const heic = /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]$/i.test(file.type);
        const hint = heic
          ? `第 ${images.length + 1} 张 HEIC 照片无法读取。请用更新版本的 Safari 打开，或试试 JPG。`
          : `第 ${images.length + 1} 张照片无法读取。请重新选择这张图，或试试 JPG。`;
        throw Object.assign(error, { hint });
      }
      draw(image, image.naturalWidth, image.naturalHeight, photos.length >= 6 ? 1120 : 1440);
      const { width, height, data } = context.getImageData(0, 0, canvas.width, canvas.height);
      images.push({ width, height, data });
      image.removeAttribute("src");
      progress.value = 12 * images.length / photos.length;
    }
    message("正在加载拼接模块…");
    stage = "启动拼接";
    const { result, compatible } = await runPanorama(images);
    const { used, skipped } = result;
    stage = "导出 JPG";
    const summary = skipped.length
      ? `已拼入 ${used.length}/${photos.length} 张。` +
        skipped.map(({ index, reason }) => `第 ${index + 1} 张：${reason}。`).join("") +
        "可以在漏掉的照片与上一张之间补拍一张。"
      : `已拼入全部 ${used.length} 张照片。`;
    await showPanorama(result, compatible ? `${summary} 本次使用兼容模式。` : summary);
  } catch (error) {
    const hint = error.hint || (error.message?.startsWith("找不到能对齐的照片")
      ? error.message : "拼接失败。请展开错误详情查看原因。");
    showError(hint, stage, error);
  } finally {
    canvas.width = canvas.height = 1;
    busy = false;
    progress.hidden = true;
    controls();
  }
});

$("share").addEventListener("click", async () => {
  try { await navigator.share({ files: [outputFile] }); }
  catch (error) { if (error.name !== "AbortError") $("download").click(); }
});
