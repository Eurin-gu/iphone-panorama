function lens(width, height) {
  return { x: (width - 1) / 2, y: (height - 1) / 2, f: 0.85 * Math.max(width, height) };
}

function toCylinder(x, y, camera) {
  const dx = (x - camera.x) / camera.f;
  return [
    camera.x + camera.f * Math.atan(dx),
    camera.y + (y - camera.y) / Math.hypot(1, dx),
  ];
}

function cylinderMaps(cv, width, height) {
  const camera = lens(width, height);
  const xMap = new cv.Mat(height, width, cv.CV_32FC1);
  const yMap = new cv.Mat(height, width, cv.CV_32FC1);
  const xs = xMap.data32F, ys = yMap.data32F;
  for (let x = 0; x < width; x++) {
    const angle = (x - camera.x) / camera.f;
    const sourceX = camera.x + camera.f * Math.tan(angle);
    const stretch = 1 / Math.cos(angle);
    for (let y = 0; y < height; y++) {
      xs[y * width + x] = sourceX;
      ys[y * width + x] = camera.y + (y - camera.y) * stretch;
    }
  }
  return [xMap, yMap];
}

function cylinderImage(cv, image, maps) {
  const source = cv.matFromImageData(image), target = new cv.Mat();
  try {
    cv.remap(source, target, maps[0], maps[1], cv.INTER_LINEAR, cv.BORDER_CONSTANT);
    return { width: image.width, height: image.height, data: new Uint8ClampedArray(target.data) };
  } finally {
    source.delete();
    target.delete();
  }
}

function midpoint(values) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

class CameraSweep {
  constructor(cv) {
    this.cv = cv;
    this.base = [0, 0];
    this.extremes = [0, 0];
    this.count = 0;
    this.clahe = new cv.CLAHE(2, new cv.Size(8, 8));
  }

  release() {
    if (this.previous && this.previous !== this.reference) this.previous.delete();
    this.reference?.delete();
    this.points?.delete();
    this.maps?.forEach(map => map.delete());
    this.clahe.delete();
  }

  keyframe(gray, position) {
    const cv = this.cv, points = [], h = gray.rows, w = gray.cols;
    const corners = new cv.Mat();
    try {
      // 分开取每一格的角点，避免所有点集中到一个近景物体上。
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) {
          const x = Math.floor(col * w / 4), y = Math.floor(row * h / 3);
          const tile = gray.roi(new cv.Rect(x, y, Math.floor((col + 1) * w / 4) - x,
            Math.floor((row + 1) * h / 3) - y));
          try {
            cv.goodFeaturesToTrack(tile, corners, 18, 0.012, 6);
            const xy = corners.data32F;
            for (let i = 0; i < xy.length; i += 2) points.push(xy[i] + x, xy[i + 1] + y);
          } finally { tile.delete(); }
        }
      }
    } finally { corners.delete(); }
    if (points.length < 48) return false;
    if (this.previous && this.previous !== this.reference && this.previous !== gray) this.previous.delete();
    if (this.reference && this.reference !== gray) this.reference.delete();
    this.points?.delete();
    this.reference = this.previous = gray;
    this.original = points;
    this.points = cv.matFromArray(points.length / 2, 1, cv.CV_32FC2, points);
    this.anchors = points;
    this.base = position;
    this.extremes[0] = Math.min(this.extremes[0], position[0]);
    this.extremes[1] = Math.max(this.extremes[1], position[0]);
    this.count++;
    return true;
  }

  resetTracking() {
    if (this.previous !== this.reference) this.previous.delete();
    this.points.delete();
    this.previous = this.reference;
    this.anchors = this.original;
    this.points = this.cv.matFromArray(this.original.length / 2, 1, this.cv.CV_32FC2, this.original);
  }

  displacement(gray) {
    const cv = this.cv, moved = new cv.Mat(), back = new cv.Mat();
    const status = new cv.Mat(), reverse = new cv.Mat(), error = new cv.Mat();
    const size = new cv.Size(19, 19);
    try {
      cv.calcOpticalFlowPyrLK(this.previous, gray, this.points, moved, status, error, size, 3);
      cv.calcOpticalFlowPyrLK(gray, this.previous, moved, back, reverse, error, size, 3);
      const before = this.points.data32F, after = moved.data32F, returned = back.data32F;
      const ok = status.data, reverseOK = reverse.data;
      const candidates = [];
      const camera = lens(gray.cols, gray.rows);
      for (let j = 0; j < ok.length; j++) {
        const i = 2 * j, x = after[i], y = after[i + 1];
        if (!ok[j] || !reverseOK[j] || x < 2 || x > gray.cols - 3 || y < 2 || y > gray.rows - 3 ||
            Math.hypot(returned[i] - before[i], returned[i + 1] - before[i + 1]) > 1.2) continue;
        const ax = this.anchors[i], ay = this.anchors[i + 1];
        const a = toCylinder(ax, ay, camera), b = toCylinder(x, y, camera);
        candidates.push({ x, y, ax, ay, dx: a[0] - b[0], dy: a[1] - b[1] });
      }
      if (candidates.length < 18) return null;
      const dx = midpoint(candidates.map(p => p.dx)), dy = midpoint(candidates.map(p => p.dy));
      const inliers = candidates.filter(p => Math.hypot(p.dx - dx, p.dy - dy) < 4);
      const agreement = inliers.length / candidates.length;
      if (inliers.length < 14 || agreement < 0.40 ||
          Math.max(...inliers.map(p => p.y)) - Math.min(...inliers.map(p => p.y)) < 0.24 * gray.rows) return null;
      const points = candidates.flatMap(p => [p.x, p.y]);
      const retained = cv.matFromArray(points.length / 2, 1, cv.CV_32FC2, points);
      if (this.previous !== this.reference) this.previous.delete();
      this.points.delete();
      this.previous = gray;
      this.points = retained;
      this.anchors = candidates.flatMap(p => [p.ax, p.ay]);
      return {
        dx: midpoint(inliers.map(p => p.dx)),
        dy: midpoint(inliers.map(p => p.dy)),
        agreement,
      };
    } finally {
      moved.delete(); back.delete(); status.delete(); reverse.delete(); error.delete();
    }
  }

  frame(image, finish) {
    const cv = this.cv, rgba = cv.matFromImageData(image), gray = new cv.Mat();
    try {
      cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
      this.clahe.apply(gray, gray);
      if (!this.count) {
        if (!this.keyframe(gray, [0, 0])) return { hint: "对准有清晰纹理的地方，稍等片刻" };
        this.maps = cylinderMaps(cv, image.width, image.height);
        return { keep: true, position: this.base, preview: cylinderImage(cv, image, this.maps), hint: "慢慢向左或向右转动手机" };
      }
      const motion = this.displacement(gray);
      if (!motion || Math.abs(motion.dx) > 0.48 * image.width || Math.abs(motion.dy) > 0.25 * image.height) {
        this.resetTracking();
        return { hint: "跟踪中断，慢慢移回刚才的位置" };
      }
      const position = [this.base[0] + motion.dx, this.base[1] + motion.dy];
      const distance = Math.max(this.extremes[0] - position[0], position[0] - this.extremes[1]);
      const threshold = (finish ? 0.08 : 0.26) * image.width;
      const keep = distance >= threshold && this.keyframe(gray, position);
      const hint = Math.abs(motion.dy) > 0.10 * image.height ? "保持手机水平，慢慢转动"
        : motion.agreement < 0.6 ? "近景和背景错位较大，尽量原地转动"
        : distance < -0.06 * image.width ? "请沿刚才的方向继续扫拍" : "正在跟踪，保持匀速";
      return { keep, position, preview: cylinderImage(cv, image, this.maps), hint };
    } finally {
      rgba.delete();
      if (gray !== this.previous && gray !== this.reference && !gray.isDeleted()) gray.delete();
    }
  }
}

async function finishCameraSweep(cv, frames, report, pause) {
  const { width, height, sampleWidth, sampleHeight } = frames[0];
  const maps = cylinderMaps(cv, width, height);
  const poses = new Map();
  const images = [];
  try {
    for (const [i, frame] of frames.entries()) {
      const [x, y] = frame.position;
      poses.set(i, [1, 0, x * width / sampleWidth, 0, 1, y * height / sampleHeight, 0, 0, 1]);
      images.push(cylinderImage(cv, frame, maps));
      if (pause) await pause();
    }
    return await blend(cv, images, poses, report, pause);
  } finally { maps.forEach(map => map.delete()); }
}

globalThis.CameraSweep = CameraSweep;
