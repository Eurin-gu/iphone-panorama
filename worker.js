importScripts("./engine.js?v=4");

function fail(error) {
  self.postMessage({ error: { name: error?.name || "Error", message: error?.message || String(error) } });
}

self.addEventListener("unhandledrejection", event => fail(event.reason));

async function start() {
  try {
    const { engine } = await loadPanoramaEngine(
      () => importScripts("./vendor/opencv.js?v=3", "./stitch.js?v=10"),
      stage => self.postMessage({ stage })
    );
    self.onmessage = async ({ data: images }) => {
      try {
        const result = await self.stitchPanorama(engine, images, (stage, done, total) => {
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
