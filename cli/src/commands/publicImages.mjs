import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { UsageError } from "../errors.mjs";
import { fields, positional } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { rewriteVerificationUri } from "./auth.mjs";
import { multipart } from "./tasks.mjs";

export const summary = "Durable public images: upload";

export const help = `dataops public-images - durable public image hosting (/api/public-images)

Usage
  dataops public-images upload <path> [--json]

Uploads a PNG, JPEG, GIF, or WebP image (up to 4 MiB) to DataOps public image
storage and prints the stored public image ID and immutable https:// URL.
Public images are served anonymously at /api/public-images/<id> — upload only
material meant to be public.

Use the returned ID with content unit attach flows, for example:
  dataops public-images upload ./cover.png
  dataops promotion attach-image <unit-id> <public-image-id>
`;

export async function upload(args, io) {
  const usage = "dataops public-images upload <path> [--json]";
  const filePath = positional(args, 0, usage);
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (err) {
    throw new UsageError(`Could not read image file "${filePath}": ${err.message}`);
  }
  if (!bytes || bytes.length === 0) {
    throw new UsageError(`Image file "${filePath}" is empty.`);
  }
  const api = apiFor(args);
  const { body, contentType } = multipart({}, { name: basename(filePath), bytes });
  const rawResult = await api.post("/api/public-images", undefined, {
    rawBody: body,
    contentType,
  });
  const imageObj = rawResult?.image
    ? {
        ...rawResult.image,
        url: rawResult.image.url ? rewriteVerificationUri(rawResult.image.url, api.base) : rawResult.image.url,
      }
    : rawResult?.image;
  const result = { ...rawResult, image: imageObj };
  if (!args.json) {
    if (!imageObj?.id || !imageObj?.url) {
      throw new UsageError("Upload succeeded but did not return a public image ID and URL.");
    }
    const dimensions = imageObj.width && imageObj.height ? `${imageObj.width}x${imageObj.height}` : undefined;
    fields(io, [
      ["id", imageObj.id],
      ["url", imageObj.url],
      ["path", imageObj.path],
      ["contentType", imageObj.contentType],
      ["sizeBytes", imageObj.sizeBytes],
      ["dimensions", dimensions],
    ]);
  }
  return result;
}

export const commands = {
  upload,
};
