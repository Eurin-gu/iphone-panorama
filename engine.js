const engineFile = "./vendor/opencv-4.12.0.wasm";
const engineMirror = "https://cdn.jsdelivr.net/gh/Eurin-gu/iphone-panorama@c3cb1971c17683ec5ba8a8dda9b367c13858876b/vendor/opencv-4.12.0.wasm";
const engineHash = "8e7b0a2f1fa7e2c319b249ccc121a69bf0cd5e415b7927abca0e961ccd5f4000";

async function downloadEngine(report) {
  let firstError;
  for (const [source, address] of [["download", engineFile], ["mirror", engineMirror]]) {
    report(source);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(address, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const wasm = await response.arrayBuffer();
      if (source === "mirror") {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", wasm));
        const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
        if (hex !== engineHash) throw new Error("备用文件校验失败");
      }
      return wasm;
    } catch (error) {
      const detail = error.name === "AbortError" ? "下载超时" : error.message;
      if (source === "download") firstError = detail;
      else throw new Error(`opencv-4.12.0.wasm 加载失败（本站：${firstError}，备用：${detail}）。`);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function loadPanoramaEngine(loadScripts, report) {
  const wasmBinary = await downloadEngine(report);
  report("initialize");
  return new Promise((resolve, reject) => {
    function done(error, engine) {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ engine });
    }
    const timer = setTimeout(() => done(new Error("opencv.js 初始化超时。")), 15000);
    globalThis.Module = { wasmBinary, onAbort: reason => done(new Error(String(reason))) };
    Promise.resolve().then(() => loadScripts()).then(() => {
      // OpenCV 自带 then，用对象包住 Module，避免 Promise 反复解析它。
      globalThis.cv.then(engine => done(null, engine));
    }).catch(error => done(error));
  });
}
