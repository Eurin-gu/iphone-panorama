const $ = id => document.getElementById(id);
const photos = [];
const limit = 10;
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { willReadFrequently: true });
let busy = false, stream, outputURL, outputFile;
let thumbnails = Promise.resolve();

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
  $("error-log").value = `步骤：${error?.stage || stage}\n已选照片：${photos.length} 张\n错误：${error?.name || "Error"} · ${reason}`;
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
  $("stitch").disabled = busy || photos.length < 2;
  $("clear").disabled = busy || photos.length === 0;
  $("pick").disabled = busy || photos.length >= limit;
  $("open-camera").disabled = busy || photos.length >= limit;
  $("take").disabled = busy || photos.length >= limit;
  for (const button of $("photos").querySelectorAll("button")) button.disabled = busy;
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
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  $("video").srcObject = null;
  $("camera-panel").hidden = true;
}

$("open-camera").addEventListener("click", async () => {
  if (stream) return $("take").focus();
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

function draw(image, width, height) {
  const scale = Math.min(1, 1440 / Math.max(width, height));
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

function runWorker(images) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("worker.js?v=3");
    let stage = "加载拼接模块";
    const timer = setTimeout(() => fail(new Error("等待拼接引擎启动超过 45 秒。")), 45000);
    function finish() {
      clearTimeout(timer);
      worker.terminate();
    }
    function fail(error) {
      finish();
      const hint = stage === "下载拼接引擎"
        ? "拼接引擎下载失败。请检查网络后再点「开始拼接」。"
        : "拼接引擎执行失败。请展开错误详情查看原因。";
      reject(Object.assign(error, { stage, hint }));
    }
    worker.onerror = event => {
      const error = new Error(event.message || "浏览器未提供拼接模块的错误信息。");
      fail(error);
    };
    worker.onmessageerror = () => fail(new Error("浏览器未能读取拼接模块返回的数据。"));
    worker.onmessage = ({ data }) => {
      if (data.result || data.error) {
        if (data.error) {
          const error = new Error(data.error.message);
          error.name = data.error.name;
          if (stage === "下载拼接引擎" || stage === "初始化拼接引擎") return fail(error);
          finish();
          reject(Object.assign(error, { stage }));
        } else {
          finish();
          resolve(data.result);
        }
      } else if (data.stage === "download") {
        stage = "下载拼接引擎";
        message("正在下载拼接引擎，首次使用可能稍慢…");
      } else if (data.stage === "initialize") {
        stage = "初始化拼接引擎";
        message("正在初始化拼接引擎…");
      } else if (data.stage === "ready") {
        clearTimeout(timer);
        stage = "传入照片";
        message("正在传入照片…");
        try { worker.postMessage(images, images.map(image => image.data.buffer)); }
        catch (error) { fail(error); }
      } else {
        if (data.stage === "retry") {
          stage = "补找未对齐照片的特征";
          message("正在补找未对齐照片的特征…");
          return;
        }
        const label = { detect: "提取特征", match: "对齐照片", blend: "融合全景" }[data.stage];
        stage = label;
        const start = { detect: 12, match: 35, blend: 75 }[data.stage];
        const span = { detect: 23, match: 40, blend: 24 }[data.stage];
        $("progress").value = start + span * data.done / data.total;
        message(`${label} ${data.done}/${data.total}`);
      }
    };
  });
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
      draw(image, image.naturalWidth, image.naturalHeight);
      const { width, height, data } = context.getImageData(0, 0, canvas.width, canvas.height);
      images.push({ width, height, data });
      image.removeAttribute("src");
      progress.value = 12 * images.length / photos.length;
    }
    message("正在加载拼接模块…");
    stage = "启动拼接";
    const { width, height, data, used, skipped } = await runWorker(images);
    stage = "导出 JPG";
    canvas.width = width;
    canvas.height = height;
    // JPG 用深色填充透视变换留下的空白区域。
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
    $("used").textContent = skipped.length
      ? `已拼入 ${used.length}/${photos.length} 张。` +
        skipped.map(({ index, reason }) => `第 ${index + 1} 张：${reason}。`).join("") +
        "可以在漏掉的照片与上一张之间补拍一张。"
      : `已拼入全部 ${used.length} 张照片。`;
    $("result").hidden = false;
    $("result-title").focus();
    message("");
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
