importScripts("./stitch.js?v=10", "./sweep.js?v=10");

function sendError(error, stage) {
  self.postMessage({ error: { name: error?.name || "Error", message: error?.message || String(error), stage } });
}

const sweep = new CameraSweep();
self.onmessage = async ({ data }) => {
  try {
    if (data.frames) {
      const result = await finishCameraSweep(data.frames, (phase, done, total) => {
        self.postMessage({ phase, done, total });
      });
      self.postMessage({ result }, [result.data.buffer]);
    } else {
      const frame = sweep.frame(data.image, data.finish);
      self.postMessage({ frame }, frame.preview ? [frame.preview.data.buffer] : []);
    }
  } catch (error) { sendError(error, data.frames ? "合成扫拍全景" : "跟踪相机画面"); }
};
self.postMessage({ ready: true });
