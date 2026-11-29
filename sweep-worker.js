importScripts("./engine.js?v=4", "./stitch.js?v=6", "./sweep.js?v=6");

function sendError(error, stage) {
  self.postMessage({ error: { name: error?.name || "Error", message: error?.message || String(error), stage } });
}

async function startSweepWorker() {
  let stage = "启动扫拍";
  try {
    const { engine } = await loadPanoramaEngine(
      () => importScripts("./vendor/opencv.js?v=3"),
      phase => {
        stage = phase;
        self.postMessage({ phase });
      }
    );
    const sweep = new CameraSweep(engine);
    self.onmessage = async ({ data }) => {
      try {
        if (data.frames) {
          sweep.release();
          const result = await finishCameraSweep(engine, data.frames, (phase, done, total) => {
            self.postMessage({ phase, done, total });
          });
          self.postMessage({ result }, [result.data.buffer]);
        } else {
          const frame = sweep.frame(data.image, data.finish);
          self.postMessage({ frame }, frame.preview ? [frame.preview.data.buffer] : []);
        }
      } catch (error) {
        sendError(error, data.frames ? "合成扫拍全景" : "跟踪相机画面");
      }
    };
    self.postMessage({ ready: true });
  } catch (error) { sendError(error, stage); }
}

startSweepWorker();
