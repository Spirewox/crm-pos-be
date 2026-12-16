import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** A receipt photo as multer hands it over (memory storage). */
export type UploadedPhoto = { buffer: Buffer; mimetype?: string; size: number };

export const RECEIPT_PHOTO_MAX_BYTES = 5_000_000;
const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const;
export type ReceiptPhotoType = keyof typeof extensions;

/** Works out the image type from the file's first bytes; the declared type is not trusted. */
export function receiptPhotoType(buffer: Buffer): ReceiptPhotoType | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Checks a receipt photo before anything is stored. */
export function checkReceiptPhoto(photo: UploadedPhoto): ReceiptPhotoType {
  if (!photo.size || photo.size > RECEIPT_PHOTO_MAX_BYTES) throw new BadRequestException('The receipt photo must be under 5 MB');
  const type = receiptPhotoType(photo.buffer);
  if (!type) throw new BadRequestException('The receipt photo must be a JPEG, PNG or WebP image');
  return type;
}

export function receiptPhotoKey(checkoutId: string, submissionId: string, type: ReceiptPhotoType) {
  return `pos-payment-receipts/${checkoutId}/${submissionId}.${extensions[type]}`;
}

/** Stores the photo privately in the bucket the CRM already uses for product images. */
export async function storeReceiptPhoto(key: string, type: ReceiptPhotoType, body: Buffer) {
  const { CRM_SPACE_ENDPOINT: endpoint, CRM_SPACE_KEY: secretAccessKey, CRM_SPACE_KEY_ID: accessKeyId, SPACE_BUCKET_NAME: bucket } = process.env;
  if (!endpoint || !secretAccessKey || !accessKeyId || !bucket) throw new ServiceUnavailableException('Receipt photos are unavailable right now. Send the reference instead.');
  const origin = new URL(endpoint.includes('://') ? endpoint : 'https://' + endpoint);
  if (origin.protocol !== 'https:') throw new ServiceUnavailableException('Receipt photo storage requires HTTPS');
  const client = new S3Client({ endpoint: origin.origin, region: origin.hostname.split('.')[0], credentials: { accessKeyId, secretAccessKey } });
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: type, ACL: 'private' }));
}
