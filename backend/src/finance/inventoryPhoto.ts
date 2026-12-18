import { createHash, randomUUID } from "crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";

// One photo per inventory item, stored privately beside the bookkeeping
// documents and read back only through the admin-only inventory routes.
// Base64 plus the JSON envelope must fit the Lambda synchronous request limit.
export const MAX_INVENTORY_PHOTO_BYTES = 4 * 1024 * 1024;
export const INVENTORY_PHOTO_PREFIX = "inventory-photos";

export class InventoryPhotoError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export type StoredInventoryPhoto = {
  key: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  updatedAt: string;
};

const FORMATS: { contentType: string; extension: string; matches: (bytes: Buffer) => boolean }[] = [
  { contentType: "image/jpeg", extension: "jpg", matches: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  {
    contentType: "image/png",
    extension: "png",
    matches: (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    contentType: "image/webp",
    extension: "webp",
    matches: (bytes) => bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP",
  },
];

/** HEIC and HEIF files: an ISO media box whose brand names the HEVC image family. */
function isHeic(bytes: Buffer) {
  return bytes.subarray(4, 8).toString("latin1") === "ftyp"
    && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(bytes.subarray(8, 12).toString("latin1"));
}

/** The photo's bytes and real format, read from the file itself, never from the declared type. */
export function decodeInventoryPhoto(body: Record<string, unknown>): { bytes: Buffer; contentType: string; extension: string } {
  if (typeof body.contentBase64 !== "string" || !body.contentBase64.length)
    throw new InventoryPhotoError("contentBase64 must contain the photo", 400);
  if (body.contentBase64.length > Math.ceil(MAX_INVENTORY_PHOTO_BYTES / 3) * 4)
    throw new InventoryPhotoError("Photo exceeds the 4 MiB limit", 413);
  const bytes = Buffer.from(body.contentBase64, "base64");
  if (bytes.toString("base64") !== body.contentBase64)
    throw new InventoryPhotoError("contentBase64 must be valid base64", 400);
  if (isHeic(bytes))
    throw new InventoryPhotoError("HEIC photos are not supported: save the photo as JPEG", 415);
  const format = FORMATS.find((candidate) => candidate.matches(bytes));
  if (!format) throw new InventoryPhotoError("Photo must be a JPEG, PNG or WebP image", 415);
  return { bytes, contentType: format.contentType, extension: format.extension };
}

function bucket() {
  const name = process.env.BOOKKEEPING_DOCUMENTS_BUCKET;
  if (!name) throw new InventoryPhotoError("Photo storage unavailable", 503);
  return name;
}

export async function storeInventoryPhoto(
  s3: S3Client,
  itemId: string,
  photo: { bytes: Buffer; contentType: string; extension: string },
): Promise<StoredInventoryPhoto> {
  const key = `${INVENTORY_PHOTO_PREFIX}/${itemId}/${randomUUID()}.${photo.extension}`;
  await s3.send(new PutObjectCommand({
    Bucket: bucket(),
    Key: key,
    Body: photo.bytes,
    ContentType: photo.contentType,
    ServerSideEncryption: "aws:kms",
    SSEKMSKeyId: process.env.BOOKKEEPING_DOCUMENTS_KMS_KEY,
  }));
  return {
    key,
    contentType: photo.contentType,
    sizeBytes: photo.bytes.length,
    sha256: createHash("sha256").update(photo.bytes).digest("hex"),
    updatedAt: new Date().toISOString(),
  };
}

export async function readInventoryPhoto(s3: S3Client, photo: StoredInventoryPhoto): Promise<Buffer> {
  const object = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: photo.key }));
  if (!object.Body) throw new InventoryPhotoError("Photo not found", 404);
  const parts: Buffer[] = [];
  for await (const part of object.Body as unknown as AsyncIterable<Uint8Array>) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

export async function deleteInventoryPhoto(s3: S3Client, photo: StoredInventoryPhoto) {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: photo.key }));
}

export function storedInventoryPhoto(value: unknown): StoredInventoryPhoto | null {
  const photo = value as StoredInventoryPhoto | undefined;
  return photo && typeof photo === "object" && typeof photo.key === "string"
    && photo.key.startsWith(`${INVENTORY_PHOTO_PREFIX}/`) ? photo : null;
}

/** What clients see of a photo: never its storage key. */
export function publicInventoryPhoto(value: unknown) {
  const photo = storedInventoryPhoto(value);
  return photo
    ? { contentType: photo.contentType, sizeBytes: photo.sizeBytes, version: photo.sha256.slice(0, 16) }
    : undefined;
}
