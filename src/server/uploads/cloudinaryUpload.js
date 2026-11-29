import path from 'node:path';
import { v2 as cloudinary } from 'cloudinary';
import { ENV } from '../../lib/config/env.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';

export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

export const MIME_TO_EXTENSIONS = {
  'image/jpeg': new Set(['.jpg', '.jpeg']),
  'image/png': new Set(['.png']),
  'image/webp': new Set(['.webp'])
};

export const MAX_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Validate upload metadata strictly server-side before signing Cloudinary parameters.
 * Rejects disallowed MIME types, disallowed/mismatched file extensions, path traversal,
 * and empty or oversized files.
 */
export function validateUploadMetadata({ fileName, mimeType, fileSize }) {
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255) {
    throw new OperationalError('বৈধ ফাইলের নাম আবশ্যক।', 400);
  }

  if (/[\0/\\]/.test(fileName) || fileName.includes('..')) {
    throw new OperationalError('অবৈধ ফাইলের নাম।', 400);
  }

  if (typeof mimeType !== 'string' || !ALLOWED_IMAGE_MIME_TYPES.has(mimeType.toLowerCase().trim())) {
    throw new OperationalError('শুধুমাত্র JPG, PNG বা WebP ছবি আপলোড করা যাবে।', 400);
  }

  const normalizedMime = mimeType.toLowerCase().trim();
  const ext = path.extname(fileName.trim()).toLowerCase();
  const allowedExts = MIME_TO_EXTENSIONS[normalizedMime];
  if (!ext || !allowedExts || !allowedExts.has(ext)) {
    throw new OperationalError('ফাইলের এক্সটেনশন এবং ফরম্যাট সামঞ্জস্যপূর্ণ নয়।', 400);
  }

  const sizeNum = Number(fileSize);
  if (!Number.isFinite(sizeNum) || sizeNum <= 0) {
    throw new OperationalError('ফাইলের সাইজ সঠিক নয়।', 400);
  }

  if (sizeNum > MAX_UPLOAD_SIZE_BYTES) {
    throw new OperationalError('ছবির সাইজ সর্বোচ্চ ৫ মেগাবাইট হতে পারবে।', 413);
  }

  return {
    fileName: fileName.trim(),
    mimeType: normalizedMime,
    extension: ext,
    fileSize: sizeNum
  };
}

/**
 * Create a constrained, server-signed Cloudinary upload payload.
 * Upload folder, allowed formats, and resource type are controlled exclusively on the server.
 */
export function createSignedUploadParams({ fileName, mimeType, fileSize }) {
  const CLOUD_NAME = ENV.CLOUDINARY.CLOUD_NAME;
  const API_KEY = ENV.CLOUDINARY.API_KEY;
  const API_SECRET = ENV.CLOUDINARY.API_SECRET;

  if (
    !CLOUD_NAME ||
    !API_KEY ||
    !API_SECRET ||
    API_KEY === '123456789012345' ||
    API_SECRET === 'your_cloudinary_api_secret_here'
  ) {
    throw new OperationalError('ক্লাউডিনারি মিডিয়া স্টোরেজ ক্রেডেনশিয়াল সার্ভারে সঠিকভাবে কনফিগার করা নেই।', 500);
  }

  validateUploadMetadata({ fileName, mimeType, fileSize });

  cloudinary.config({
    cloud_name: CLOUD_NAME,
    api_key: API_KEY,
    api_secret: API_SECRET
  });

  const timestamp = Math.round(Date.now() / 1000);
  const folder = ENV.CLOUDINARY.UPLOAD_FOLDER || 'phulkini_products';
  const allowedFormats = 'jpg,jpeg,png,webp';

  const paramsToSign = {
    allowed_formats: allowedFormats,
    folder,
    timestamp
  };

  const signature = cloudinary.utils.api_sign_request(paramsToSign, API_SECRET);

  return {
    signature,
    timestamp,
    cloudName: CLOUD_NAME,
    apiKey: API_KEY,
    folder,
    allowedFormats,
    resourceType: 'image',
    maxFileSizeBytes: MAX_UPLOAD_SIZE_BYTES
  };
}
