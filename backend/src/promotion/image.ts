import { createHash } from 'node:crypto';
import { MAX_PUBLIC_IMAGE_BYTES, readPublicImage, validatePublicImageId, validatePublicImage } from '../publicImages';
import { FileStorageError } from '../storage';
import { PromotionError } from './model';

export function promotionImageInput(value: unknown): string {
  if (typeof value !== 'string') throw new PromotionError(400, 'invalid_image_id', 'Give a DataOps public image ID including its extension');
  try {
    return validatePublicImageId(value).id;
  } catch (error) {
    if (error instanceof FileStorageError) throw new PromotionError(error.statusCode, error.code, error.message);
    throw error;
  }
}

export async function loadPromotionImage(id: string) {
  try {
    const { data } = await readPublicImage(id);
    if (!data.length || data.length > MAX_PUBLIC_IMAGE_BYTES) {
      throw new PromotionError(400, 'invalid_image_size', 'The stored image must be nonempty and at most 4 MiB');
    }
    const { ext, contentType } = validatePublicImage(data);
    if (!id.endsWith(`.${ext}`)) throw new PromotionError(409, 'image_format_mismatch', 'The stored image does not match its file extension');
    return { data, contentType, sha256: createHash('sha256').update(data).digest('hex') };
  } catch (error) {
    if (error instanceof FileStorageError) throw new PromotionError(error.statusCode, error.code, error.message);
    throw error;
  }
}
