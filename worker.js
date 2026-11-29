function fail(error) {
  self.postMessage({ error: { name: error?.name || "Error", message: error?.message || String(error) } });
}

self.addEventListener("unhandledrejection", event => fail(event.reason));

async function start() {
  try {
    self.postMessage({ stage: "download" });
    const response = await fetch("./vendor/opencv-4.12.0.wasm");
    if (!response.ok) throw new Error(`拼接引擎下载失败，HTTP ${response.status}。`);
    const wasmBinary = await response.arrayBuffer();
    self.postMessage({ stage: "initialize" });
    self.Module = { wasmBinary, onAbort: reason => fail(new Error(String(reason))) };
    importScripts("./vendor/opencv.js?v=3", "./stitch.js?v=3");
    // 这个 OpenCV 构建返回带 then 的 Module，用对象包一层来等待初始化。
    const { engine } = await new Promise(resolve => self.cv.then(engine => resolve({ engine })));
    self.onmessage = ({ data: images }) => {
      try {
        const result = self.stitchPanorama(engine, images, (stage, done, total) => {
          self.postMessage({ stage, done, total });
        });
        self.postMessage({ result }, [result.data.buffer]);
      } catch (error) {
        fail(error);
      }
    };
    self.postMessage({ stage: "ready" });
  } catch (error) {
    fail(error);
  }
}

start();
