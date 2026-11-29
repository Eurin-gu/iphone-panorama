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
}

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
  } catch {
    closeCamera();
    message("无法打开后摄。请在 Safari 允许相机权限，或从相册选图。", true);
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
  draw(video, video.videoWidth, video.videoHeight);
  try {
    const blob = await jpg(canvas);
    addPhotos([new File([blob], `拍摄-${photos.length + 1}.jpg`, { type: blob.type })]);
    if (photos.length < limit) message(`已拍 ${photos.length} 张。转动一点再拍下一张。`);
  } catch { message("这张照片没能保存，请再拍一次。", true); }
  finally { controls(); }
});

function runWorker(images) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("worker.js");
    worker.onerror = () => {
      worker.terminate();
      reject(new Error("拼接模块加载失败，请刷新页面后重试。"));
    };
    worker.onmessage = ({ data }) => {
      if (data.result || data.error) {
        worker.terminate();
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      } else {
        if (data.stage === "retry") {
          message("正在补找未对齐照片的特征…");
          return;
        }
        const label = { detect: "提取特征", match: "对齐照片", blend: "融合全景" }[data.stage];
        const start = { detect: 12, match: 35, blend: 75 }[data.stage];
        const span = { detect: 23, match: 40, blend: 24 }[data.stage];
        $("progress").value = start + span * data.done / data.total;
        message(`${label} ${data.done}/${data.total}`);
      }
    };
    worker.postMessage(images, images.map(image => image.data.buffer));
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
  try {
    await thumbnails;
    const images = [];
    for (const { file, url } of photos) {
      message(`读取照片 ${images.length + 1}/${photos.length}`);
      const image = new Image();
      image.src = url;
      try { await image.decode(); }
      catch { throw new Error(`无法读取「${file.name}」。HEIC 请用 iOS 17 或更新版本的 Safari 打开。`); }
      draw(image, image.naturalWidth, image.naturalHeight);
      images.push(context.getImageData(0, 0, canvas.width, canvas.height));
      image.removeAttribute("src");
      progress.value = 12 * images.length / photos.length;
    }
    message("正在启动拼接模块…");
    const { width, height, data, used } = await runWorker(images);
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
    const skipped = photos.map((_, i) => i).filter(i => !used.includes(i));
    $("used").textContent = skipped.length
      ? `已拼入 ${used.length}/${photos.length} 张。第 ${skipped.map(i => i + 1).join("、")} 张未能对齐。`
      : `已拼入全部 ${used.length} 张照片。`;
    $("result").hidden = false;
    $("result-title").focus();
    message("");
  } catch (error) {
    message(error.message || "拼接失败。请减少图片数量，或换一组重叠更多的照片。", true);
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
