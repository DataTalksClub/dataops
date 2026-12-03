import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolateConfig, fakePortal } from "./helpers.mjs";

isolateConfig();
const promotion = await import("../src/commands/promotion.mjs");
const { probeVideo, videoContentType } = await import("../src/videoUpload.mjs");
const io = { print() {} };

/** A stand-in for the presigned S3 PUT: records each upload's headers and bytes. */
async function fakeBucket() {
  const uploads = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      uploads.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { uploads, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("attach-video asks for a presigned PUT, streams the file to it with its exact size, then attaches it", async () => {
  const bucket = await fakeBucket();
  const dir = mkdtempSync(path.join(tmpdir(), "dataops-video-test-"));
  const file = path.join(dir, "clip.mp4");
  const bytes = Buffer.from("not really a video, but bytes all the same");
  writeFileSync(file, bytes);
  try {
    const calls = fakePortal({
      "POST /api/promotion/units/u-9/media/upload-url": ({ body }) => ({
        url: `${bucket.base}/put/${body.name}`,
        key: `promotion-media/u-9/abc/${body.name}`,
        headers: { "content-type": body.contentType },
      }),
      "PUT /api/promotion/units/u-9/media": ({ body }) => ({
        unit: { id: "u-9", status: "draft", media: { ...body, size: body.size } },
      }),
    });
    const lines = [];
    const result = await promotion.commands["attach-video"]({ _: ["u-9", file], noProbe: true }, { print: (line) => lines.push(line) });
    assert.deepEqual(calls[0].body, { kind: "video", name: "clip.mp4", contentType: "video/mp4", size: bytes.length });
    assert.equal(bucket.uploads.length, 1);
    assert.equal(bucket.uploads[0].method, "PUT");
    assert.equal(bucket.uploads[0].headers["content-type"], "video/mp4");
    assert.equal(bucket.uploads[0].headers["content-length"], String(bytes.length));
    assert.equal(bucket.uploads[0].headers["transfer-encoding"], undefined, "S3 refuses chunked uploads");
    assert.deepEqual(bucket.uploads[0].body, bytes);
    assert.deepEqual(calls[1].body, { key: "promotion-media/u-9/abc/clip.mp4", name: "clip.mp4", contentType: "video/mp4", size: bytes.length });
    assert.equal(result.unit.media.name, "clip.mp4");
    assert.match(lines.at(-1), /Attached clip\.mp4 to u-9/);
  } finally {
    bucket.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attach-video refuses other file types before calling the portal", async () => {
  const calls = fakePortal({});
  await assert.rejects(() => promotion.commands["attach-video"]({ _: ["u-9", "talk.avi"] }, io), /\.mp4, \.mov or \.webm/);
  assert.equal(calls.length, 0);
  assert.equal(videoContentType("A.MOV"), "video/quicktime");
  assert.equal(videoContentType("a.webm"), "video/webm");
});

test("probeVideo reads ffprobe's duration and swaps dimensions of a rotated phone video", () => {
  const run = () => ({
    status: 0,
    stdout: JSON.stringify({
      streams: [{ width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] }],
      format: { duration: "41.733" },
    }),
  });
  assert.deepEqual(probeVideo("x.mov", run), { durationSec: 41.733, width: 1080, height: 1920 });
  assert.deepEqual(probeVideo("x.mov", () => ({ error: new Error("ENOENT") })), {});
});

test("mark-published records one platform's link", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units/u-9/published": ({ body }) => ({ unit: { id: "u-9", status: "approved", publishedUrls: { [body.platform]: body.url } } }),
  });
  await promotion.commands["mark-published"]({ _: ["u-9"], platform: "tiktok", link: "https://www.tiktok.com/@a/video/1", json: true }, io);
  assert.deepEqual(calls[0].body, { platform: "tiktok", url: "https://www.tiktok.com/@a/video/1" });
  await promotion.commands["mark-published"]({ _: ["u-9"], platform: "youtube", link: "" }, io);
  assert.deepEqual(calls[1].body, { platform: "youtube", url: "" });
  await assert.rejects(() => promotion.commands["mark-published"]({ _: ["u-9"], platform: "vine", link: "x" }, io), /--platform/);
  await assert.rejects(() => promotion.commands["mark-published"]({ _: ["u-9"], platform: "tiktok" }, io), /--link/);
});
