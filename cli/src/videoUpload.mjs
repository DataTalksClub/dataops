// Upload a short video to a promo unit: ask the portal for a presigned S3 PUT,
// stream the file straight to the bucket (it can be ~1 GB, far over what the
// API Lambda accepts), then attach it. ffprobe/ffmpeg, when installed, give
// the duration, the dimensions and a poster frame, as the browser does.
import { spawnSync } from "node:child_process";
import { createReadStream, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { UsageError } from "./errors.mjs";
import { enc } from "./format.mjs";

const VIDEO_TYPES = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
export const MAX_VIDEO_BYTES = 1024 ** 3;

export function videoContentType(file) {
  const type = VIDEO_TYPES[path.extname(String(file)).toLowerCase()];
  if (!type) throw new UsageError(`${file}: attach an .mp4, .mov or .webm video`);
  return type;
}

/** PUT a file to a presigned URL as a stream, with an exact content-length (S3 refuses chunked uploads). */
export function putFile(url, file, size, headers) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = (target.protocol === "http:" ? http : https).request(target, {
      method: "PUT",
      headers: { ...headers, "content-length": String(size) },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`Upload failed (${response.statusCode}): ${Buffer.concat(chunks).toString("utf8").slice(0, 300)}`));
      });
    });
    request.on("error", reject);
    const stream = createReadStream(file);
    stream.on("error", (error) => request.destroy(error));
    stream.pipe(request);
  });
}

/** Duration and display dimensions from ffprobe, or {} when it is not installed or cannot read the file. */
export function probeVideo(file, run = spawnSync) {
  const result = run("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration",
    "-of", "json", file,
  ], { encoding: "utf8" });
  if (result.error || result.status !== 0) return {};
  try {
    const data = JSON.parse(result.stdout);
    const stream = data.streams?.[0] || {};
    const rotation = Math.abs(Number(stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0));
    const turned = rotation === 90 || rotation === 270;
    const width = Number(turned ? stream.height : stream.width) || undefined;
    const height = Number(turned ? stream.width : stream.height) || undefined;
    const durationSec = Number(data.format?.duration) || undefined;
    return Object.fromEntries(Object.entries({ durationSec, width, height }).filter(([, value]) => value));
  } catch {
    return {};
  }
}

/** A JPEG poster frame from ffmpeg, or null when it is not installed. */
export function posterFrame(file, dir, run = spawnSync) {
  const out = path.join(dir, "poster.jpg");
  const result = run("ffmpeg", ["-v", "error", "-ss", "0.5", "-i", file, "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "4", "-y", out]);
  if (result.error || result.status !== 0) return null;
  try {
    return { file: out, size: statSync(out).size };
  } catch {
    return null;
  }
}

/** Upload `file` as the video of unit `id` and attach it. */
export async function attachVideo(api, id, file, { probe = true, version, onProgress = () => {} } = {}) {
  const contentType = videoContentType(file);
  let size;
  try {
    size = statSync(file).size;
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${error.message}`);
  }
  if (!size) throw new UsageError(`${file} is empty`);
  if (size > MAX_VIDEO_BYTES) throw new UsageError(`${file} is ${(size / 1024 ** 2).toFixed(0)} MB; the limit is 1024 MB`);
  const name = path.basename(String(file));
  const meta = probe ? probeVideo(file) : {};
  const route = `/api/promotion/units/${enc(id)}`;

  let posterKey;
  const dir = probe ? mkdtempSync(path.join(tmpdir(), "dataops-poster-")) : null;
  try {
    const poster = dir ? posterFrame(file, dir) : null;
    if (poster) {
      onProgress("poster");
      const slot = await api.post(`${route}/media/upload-url`, { kind: "poster", name: "poster.jpg", contentType: "image/jpeg", size: poster.size });
      await putFile(slot.url, poster.file, poster.size, slot.headers);
      posterKey = slot.key;
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }

  onProgress("video");
  const slot = await api.post(`${route}/media/upload-url`, { kind: "video", name, contentType, size });
  await putFile(slot.url, file, size, slot.headers);
  onProgress("attach");
  return api.put(`${route}/media`, {
    key: slot.key, name, contentType, size, ...meta,
    ...(posterKey ? { posterKey } : {}),
    ...(version !== undefined ? { version } : {}),
  });
}
