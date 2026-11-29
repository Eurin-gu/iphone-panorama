importScripts("./vendor/opencv.js", "./stitch.js");

self.onmessage = async ({ data: images }) => {
  try {
    // 这个 OpenCV 构建返回带 then 的 Module，用对象包一层来等待初始化。
    const { engine } = await new Promise(resolve => self.cv.then(engine => resolve({ engine })));
    const result = self.stitchPanorama(engine, images, (stage, done, total) => {
      self.postMessage({ stage, done, total });
    });
    self.postMessage({ result }, [result.data.buffer]);
  } catch (error) {
    self.postMessage({ error: { name: error?.name || "Error", message: error?.message || String(error) } });
  }
};
