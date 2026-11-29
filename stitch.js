const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function multiply(a, b) {
  return a.map((_, i) => {
    const r = 3 * Math.floor(i / 3), c = i % 3;
    return a[r] * b[c] + a[r + 1] * b[c + 3] + a[r + 2] * b[c + 6];
  });
}

function corners(h, { width: w, height: t }) {
  const xy = [[0, 0], [w, 0], [w, t], [0, t]];
  const depth = xy.map(([x, y]) => h[6] * x + h[7] * y + h[8]);
  if (depth.some(z => z * depth[0] <= 0) ||
      Math.max(...depth.map(Math.abs)) > 5 * Math.min(...depth.map(Math.abs))) return;
  return xy.map(([x, y], i) => [
    (h[0] * x + h[1] * y + h[2]) / depth[i],
    (h[3] * x + h[4] * y + h[5]) / depth[i],
  ]);
}

function extent(points) {
  const x = points.map(p => p[0]), y = points.map(p => p[1]);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

function featureSet(cv, image, orb, clahe, empty) {
  const rgba = cv.matFromImageData(image), gray = new cv.Mat(), small = new cv.Mat();
  const points = new cv.KeyPointVector(), descriptors = new cv.Mat();
  const scale = Math.min(1, 850 / Math.max(image.width, image.height));
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
    cv.resize(gray, small, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
    clahe.apply(small, small);
    orb.detectAndCompute(small, empty, points, descriptors);
    const coordinates = Array.from({ length: points.size() }, (_, i) => {
      const { x, y } = points.get(i).pt;
      return [x * image.width / small.cols, y * image.height / small.rows];
    });
    return { coordinates, descriptors };
  } finally {
    rgba.delete(); gray.delete(); small.delete(); points.delete();
  }
}

function matchPair(cv, matcher, features, images, i, j, retry) {
  const a = features[i], b = features[j];
  const minimum = retry ? 10 : 12;
  const ratio = retry ? 0.85 : 0.80;
  if (Math.min(a.descriptors.rows, b.descriptors.rows) < minimum) return;
  const pairs = new cv.DMatchVectorVector(), good = new Map();
  try {
    matcher.knnMatch(a.descriptors, b.descriptors, pairs, 2);
    for (let k = 0; k < pairs.size(); k++) {
      const pair = pairs.get(k);
      if (pair.size() === 2) {
        const m = pair.get(0), n = pair.get(1);
        if (m.distance < ratio * n.distance && (!good.has(m.trainIdx) || m.distance < good.get(m.trainIdx).distance)) {
          good.set(m.trainIdx, m);
        }
      }
      pair.delete();
    }
  } finally { pairs.delete(); }
  const matches = [...good.values()];
  if (matches.length < minimum) return;
  const p = matches.map(m => a.coordinates[m.queryIdx]);
  const q = matches.map(m => b.coordinates[m.trainIdx]);
  const from = cv.matFromArray(p.length, 1, cv.CV_32FC2, p.flat());
  const to = cv.matFromArray(p.length, 1, cv.CV_32FC2, q.flat());
  const mask = new cv.Mat();
  const map = cv.findHomography(from, to, cv.RANSAC, 4, mask);
  const inverse = new cv.Mat();
  try {
    const inliers = Array.from(mask.data);
    const count = inliers.filter(Boolean).length;
    // 重叠区小的时候，无关点占比更高。允许比例低一点，但要有更多内点支撑。
    const fraction = count / matches.length;
    const supported = fraction >= 0.25 || (count >= 20 && fraction >= (retry ? 0.16 : 0.18));
    if (map.empty() || count < minimum || !supported) return;
    const spread = (points, image) => {
      const [l, t, r, b] = extent(points.filter((_, k) => inliers[k]));
      return (r - l) * (b - t) / (image.width * image.height);
    };
    if (Math.min(spread(p, images[i]), spread(q, images[j])) < (retry ? 0.015 : 0.025)) return;
    if (!cv.invert(map, inverse, cv.DECOMP_LU)) return;
    const forward = Array.from(map.data64F), backward = Array.from(inverse.data64F);
    if (!corners(forward, images[i]) || !corners(backward, images[j])) return;
    return { i, j, forward, backward, score: count * Math.sqrt(count / matches.length) };
  } finally {
    from.delete(); to.delete(); mask.delete(); map.delete(); inverse.delete();
  }
}

function align(images, edges) {
  const groups = images.map((_, i) => {
    const distance = new Map([[i, 0]]);
    for (const k of distance.keys()) {
      for (const { i: a, j: b } of edges) {
        const next = k === a ? b : k === b ? a : -1;
        if (next >= 0 && !distance.has(next)) distance.set(next, distance.get(k) + 1);
      }
    }
    return { i, count: distance.size, cost: [...distance.values()].reduce((a, b) => a + b, 0) };
  });
  groups.sort((a, b) => b.count - a.count || a.cost - b.cost);
  let best = new Map();
  for (const { i, count } of groups) {
    if (count <= best.size) break;
    const poses = new Map([[i, identity]]);
    const sorted = [...edges].sort((a, b) => b.score - a.score);
    while (poses.size < count) {
      const edge = sorted.find(({ i, j }) => poses.has(i) !== poses.has(j));
      if (!edge) break;
      const from = poses.has(edge.i) ? edge.j : edge.i;
      const to = from === edge.j ? edge.i : edge.j;
      const pose = multiply(poses.get(to), from === edge.j ? edge.backward : edge.forward);
      if (corners(pose, images[from])) poses.set(from, pose);
      else sorted.splice(sorted.indexOf(edge), 1);
    }
    if (poses.size > best.size) best = poses;
    if (poses.size === groups[0].count) break;
  }
  return best;
}

function chooseView(cv, images, poses) {
  let best = poses, bestScore = Infinity;
  for (const candidate of poses.values()) {
    const matrix = cv.matFromArray(3, 3, cv.CV_64F, candidate), inverse = new cv.Mat();
    const valid = cv.invert(matrix, inverse, cv.DECOMP_LU);
    const inv = Array.from(inverse.data64F);
    matrix.delete(); inverse.delete();
    if (!valid) continue;
    const adjusted = new Map([...poses].map(([i, pose]) => [i, multiply(inv, pose)]));
    const projected = [...adjusted].map(([i, pose]) => corners(pose, images[i]));
    if (projected.some(points => !points)) continue;
    const stretch = projected.map(([a, b, c, d]) => {
      const length = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const width = length(a, b) / length(d, c);
      const height = length(a, d) / length(b, c);
      return Math.max(Math.abs(Math.log(width)), Math.abs(Math.log(height)));
    });
    const score = Math.max(...stretch);
    if (score < bestScore) {
      bestScore = score;
      best = adjusted;
    }
  }
  return best;
}

function cropBorders(data, confidence, width, height) {
  const step = 6;
  const cols = Math.floor(width / step), rows = Math.floor(height / step);
  const heights = new Int32Array(cols);
  let best = { area: 0 };
  let covered = 0;
  for (let row = 0; row < rows; row++) {
    const top = row * step * width, bottom = top + (step - 1) * width;
    for (let col = 0; col < cols; col++) {
      const left = col * step, right = left + step - 1;
      const valid = confidence[top + left] && confidence[top + right] &&
        confidence[bottom + left] && confidence[bottom + right];
      heights[col] = valid ? heights[col] + 1 : 0;
      if (valid) covered++;
    }
    const stack = [];
    for (let col = 0; col <= cols; col++) {
      const height = col === cols ? 0 : heights[col];
      while (stack.length && heights[stack.at(-1)] > height) {
        const h = heights[stack.pop()], x = stack.length ? stack.at(-1) + 1 : 0;
        const w = col - x, area = w * h;
        if (area > best.area) best = { x, y: row + 1 - h, w, h, area };
      }
      stack.push(col);
    }
  }
  // 裁切会丢掉太多内容时，保留原来的投影边界。
  if (covered > cols * rows * 0.96 || best.area < covered * 0.43) return { data, width, height };
  const x = best.x * step, y = best.y * step, w = best.w * step, h = best.h * step;
  const cropped = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const offset = ((y + row) * width + x) * 4;
    cropped.set(data.subarray(offset, offset + w * 4), row * w * 4);
  }
  return { width: w, height: h, data: cropped };
}

async function blend(cv, images, poses, report, pause) {
  const bounds = extent([...poses].flatMap(([index, pose]) => corners(pose, images[index])));
  const spanX = bounds[2] - bounds[0], spanY = bounds[3] - bounds[1];
  const scale = Math.min(1, 3600 / Math.max(spanX, spanY), Math.sqrt(3600000 / (spanX * spanY)));
  const width = Math.ceil(spanX * scale), height = Math.ceil(spanY * scale);
  const screen = [scale, 0, -bounds[0] * scale, 0, scale, -bounds[1] * scale, 0, 0, 1];
  const output = new Uint8ClampedArray(width * height * 4);
  const confidence = new Uint8Array(width * height);
  let done = 0;
  for (const [index, pose] of poses) {
    const image = images[index];
    const source = cv.matFromImageData(image), warped = new cv.Mat();
    const transform = cv.matFromArray(3, 3, cv.CV_64F, multiply(screen, pose));
    // Alpha 记录离原图边缘的距离，融合时优先取画面中间。
    const sourcePixels = source.data;
    for (let y = 0; y < source.rows; y++) {
      for (let x = 0; x < source.cols; x++) {
        const distance = Math.min(x + 1, source.cols - x, y + 1, source.rows - y);
        sourcePixels[(y * source.cols + x) * 4 + 3] = Math.min(255, distance * 3);
      }
    }
    try {
      cv.warpPerspective(source, warped, transform, new cv.Size(width, height),
        cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
      const pixels = warped.data;
      const ratios = [];
      for (let p = 0; p < confidence.length; p += 53) {
        const k = p * 4;
        if (confidence[p] < 100 || pixels[k + 3] < 100) continue;
        const a = output[k] + output[k + 1] + output[k + 2];
        const b = pixels[k] + pixels[k + 1] + pixels[k + 2];
        if (Math.min(a, b) > 90 && Math.max(a, b) < 700) ratios.push(a / b);
      }
      ratios.sort((a, b) => a - b);
      const gain = ratios.length >= 20 ? Math.min(1.5, Math.max(0.67, ratios[ratios.length >> 1])) : 1;
      for (let p = 0; p < confidence.length; p++) {
        const k = p * 4, weight = pixels[k + 3], prior = confidence[p];
        if (weight === 0) continue;
        const r = Math.min(255, pixels[k] * gain);
        const g = Math.min(255, pixels[k + 1] * gain);
        const b = Math.min(255, pixels[k + 2] * gain);
        const difference = (Math.abs(output[k] - r) + Math.abs(output[k + 1] - g) + Math.abs(output[k + 2] - b)) / 3;
        // 差异很大时优先用单张，减少近景重影。
        const mix = prior === 0 ? 1 : difference >= 35 ? Number(weight > prior) : weight / (weight + prior);
        output[k] += (r - output[k]) * mix;
        output[k + 1] += (g - output[k + 1]) * mix;
        output[k + 2] += (b - output[k + 2]) * mix;
        output[k + 3] = 255;
        confidence[p] = Math.max(prior, weight);
      }
    } finally { source.delete(); warped.delete(); transform.delete(); }
    report("blend", ++done, poses.size);
    if (pause) await pause();
  }
  return { ...cropBorders(output, confidence, width, height), used: [...poses.keys()] };
}

async function matchImages(cv, images, detector, report, pause, connected) {
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const clahe = new cv.CLAHE(2, new cv.Size(8, 8)), empty = new cv.Mat();
  const features = [], edges = [];
  try {
    for (const image of images) {
      features.push(featureSet(cv, image, detector, clahe, empty));
      report("detect", features.length, images.length);
      if (pause) await pause();
    }
    let done = 0;
    for (let i = 0; i < images.length; i++) {
      for (let j = i + 1; j < images.length; j++) {
        if (connected?.has(i) && connected.has(j)) continue;
        let edge = matchPair(cv, matcher, features, images, i, j, !!connected);
        if (!edge && connected) edge = matchPair(cv, matcher, features, images, j, i, true);
        if (edge) edges.push(edge);
        report("match", ++done, images.length * (images.length - 1) / 2);
        if (pause) await pause();
      }
    }
    return edges;
  } finally {
    features.forEach(({ descriptors }) => descriptors.delete());
    detector.delete(); matcher.delete(); clahe.delete(); empty.delete();
  }
}

async function stitchPanorama(cv, images, report = () => {}, pause) {
  const edges = await matchImages(cv, images, new cv.ORB(2600), report, pause);
  let poses = align(images, edges);
  if (poses.size < images.length) {
    // ORB 漏匹配时，用另一种特征补搜缺少的相邻画面。
    report("retry", 0, 1);
    const more = await matchImages(cv, images, new cv.AKAZE(), () => {}, pause, poses);
    edges.push(...more);
    const retry = align(images, edges);
    if (retry.size > poses.size) poses = retry;
  }
  if (poses.size < 2) throw new Error("找不到能对齐的照片。请选同一场景、重叠约三到五成的画面。");
  const skipped = images.flatMap((_, index) => {
    if (poses.has(index)) return [];
    const neighbors = edges.filter(({ i, j }) => i === index || j === index)
      .map(({ i, j }) => i === index ? j : i);
    const reason = neighbors.some(i => poses.has(i))
      ? "接入后画面拉伸过大"
      : neighbors.length ? "和已拼入的画面接不上" : "重叠区域里找不到足够可靠的对应点";
    return [{ index, reason }];
  });
  return { ...await blend(cv, images, chooseView(cv, images, poses), report, pause), skipped };
}

globalThis.stitchPanorama = stitchPanorama;
