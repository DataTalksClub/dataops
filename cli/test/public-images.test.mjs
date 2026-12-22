import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("public-images upload", () => {
  test("uploads an image via POST /api/public-images and prints ID and URL for attach flows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dataops-pub-img-"));
    try {
      const imgPath = path.join(dir, "cover.png");
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(imgPath, pngBytes);

      const imageId = "22222222-2222-4222-8222-222222222222.png";
      const calls = fakePortal({
        "POST /api/public-images": (req) => {
          const ct = req.headers["content-type"] || req.headers["Content-Type"] || "";
          assert.match(ct, /^multipart\/form-data; boundary=/);
          assert.ok(Buffer.from(req.body || "").includes(pngBytes));
          return {
            status: 201,
            body: {
              image: {
                id: imageId,
                path: `/api/public-images/${imageId}`,
                contentType: "image/png",
                sizeBytes: pngBytes.length,
                width: 1,
                height: 1,
                url: `https://lambda.raw.test/api/public-images/${imageId}`,
              },
            },
          };
        },
        "PUT /api/promotion/units/u-1/image": (req) => {
          assert.equal(req.body.publicImageId, imageId);
          return {
            status: 200,
            body: {
              unit: {
                id: "u-1",
                status: "draft",
                image: { publicImageId: imageId, sha256: "a".repeat(64) },
              },
            },
          };
        },
      });

      const io = captureIo();
      const code = await run(["public-images", "upload", imgPath], io);
      assert.equal(code, 0, io.errors.join("\n"));
      assert.equal(calls.length, 1);
      const output = io.text();
      assert.match(output, new RegExp(`id:\\s+${imageId.replace(".", "\\.")}`));
      assert.match(output, new RegExp(`url:\\s+https://portal\\.test/api/public-images/${imageId.replace(".", "\\.")}`));
      assert.match(output, /dimensions:\s+1x1/);

      const jsonIo = captureIo();
      const jsonCode = await run(["public-images", "upload", imgPath, "--json"], jsonIo);
      assert.equal(jsonCode, 0, jsonIo.errors.join("\n"));
      const parsed = jsonIo.json();
      assert.equal(parsed.image.id, imageId);
      assert.equal(parsed.image.url, `https://portal.test/api/public-images/${imageId}`);

      const attachIo = captureIo();
      const attachCode = await run(["promotion", "attach-image", "u-1", parsed.image.id], attachIo);
      assert.equal(attachCode, 0, attachIo.errors.join("\n"));
      assert.match(attachIo.text(), new RegExp(`Attached ${imageId.replace(".", "\\.")} to u-1`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails loudly when path is missing, unreadable, or empty", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dataops-pub-img-err-"));
    try {
      fakePortal({});

      const usageIo = captureIo();
      const usageCode = await run(["public-images", "upload"], usageIo);
      assert.notEqual(usageCode, 0);
      assert.match(usageIo.errors.join("\n"), /Usage: dataops public-images upload <path>/);

      const missingIo = captureIo();
      const missingCode = await run(["public-images", "upload", path.join(dir, "nope.png")], missingIo);
      assert.notEqual(missingCode, 0);
      assert.match(missingIo.errors.join("\n"), /Could not read image file/);

      const emptyPath = path.join(dir, "empty.png");
      writeFileSync(emptyPath, Buffer.alloc(0));
      const emptyIo = captureIo();
      const emptyCode = await run(["public-images", "upload", emptyPath], emptyIo);
      assert.notEqual(emptyCode, 0);
      assert.match(emptyIo.errors.join("\n"), /empty/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is exposed in top-level help, family help, and help search", async () => {
    fakePortal({});

    const topIo = captureIo();
    assert.equal(await run(["--help"], topIo), 0);
    assert.match(topIo.text(), /public-images\s+Durable public images: upload/);

    const familyIo = captureIo();
    assert.equal(await run(["public-images", "--help"], familyIo), 0);
    assert.match(familyIo.text(), /dataops public-images upload <path>/);

    const searchIo = captureIo();
    assert.equal(await run(["help", "image"], searchIo), 0);
    assert.match(searchIo.text(), /public-images/);
  });
});
