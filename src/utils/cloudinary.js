/**
 * Cloudinary Upload Utility for Phul Kini Boutique
 * Uses server-signed upload parameters only (no unsigned preset or secret exposure).
 */

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/**
 * Upload an image file to Cloudinary using a server-issued signature.
 * @param {File} file
 * @returns {Promise<string>} Uploaded Image Secure URL
 */
export async function uploadToCloudinary(file) {
  if (!file) throw new Error('আপলোডের জন্য কোনো ফাইল পাওয়া যায়নি');

  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    throw new Error('শুধুমাত্র JPG, PNG বা WebP ছবি আপলোড করা যাবে');
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error('ছবির সাইজ ৫ মেগাবাইটের কম হতে হবে');
  }

  const signRes = await fetch('/api/uploads/sign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      mimeType: file.type,
      fileSize: file.size
    })
  });

  const signData = await signRes.json();
  if (!signRes.ok || !signData.success) {
    throw new Error(signData.message || 'আপলোড অনুমতি যাচাই করা যায়নি');
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('api_key', signData.apiKey);
  formData.append('timestamp', String(signData.timestamp));
  formData.append('signature', signData.signature);
  formData.append('folder', signData.folder);
  formData.append('allowed_formats', signData.allowedFormats);

  const url = `https://api.cloudinary.com/v1_1/${signData.cloudName}/image/upload`;
  const response = await fetch(url, {
    method: 'POST',
    body: formData
  });

  const data = await response.json();
  if (!response.ok || !data.secure_url) {
    throw new Error(data?.error?.message || 'Cloudinary আপলোড ব্যর্থ হয়েছে');
  }

  return data.secure_url;
}
