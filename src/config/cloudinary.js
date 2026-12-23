import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';

const isCloudinaryConfigured = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET,
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

export const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB
  },
});

export function isCloudinaryReady() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET,
  );
}

export function uploadBufferToCloudinary(
  buffer,
  { folder = 'general', originalName = 'file', resourceType = 'auto' } = {},
) {
  return new Promise((resolve, reject) => {
    if (!isCloudinaryReady()) {
      return reject(
        new Error(
          'Cloudinary is not configured. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in server/.env.',
        ),
      );
    }

    const baseFolder = process.env.CLOUDINARY_FOLDER || 'ashoka-ats';
    const extMatch = originalName.match(/(\.[a-zA-Z0-9]+)$/);
    const ext = extMatch ? extMatch[1].toLowerCase() : '';
    const isDocument = ['.pdf', '.doc', '.docx'].includes(ext);
    const effectiveResourceType =
      resourceType === 'auto' && isDocument ? 'raw' : resourceType;

    const cleanName = originalName
      .replace(/\.[^/.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 60);

    // For Cloudinary raw resources, keep the file extension in public_id
    const publicId =
      effectiveResourceType === 'raw' && ext
        ? `${cleanName}_${Date.now()}${ext}`
        : `${cleanName}_${Date.now()}`;

    const stream = cloudinary.uploader.upload_stream(
      {
        folder: `${baseFolder}/${folder}`,
        public_id: publicId,
        resource_type: effectiveResourceType,
        access_mode: 'public',
      },
      (error, result) => {
        if (error) return reject(error);
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
          format: result.format || ext.replace('.', ''),
          bytes: result.bytes,
          resourceType: result.resource_type,
        });
      },
    );

    stream.end(buffer);
  });
}

export function getSignedCloudinaryDownloadUrl(fileUrl) {
  if (!isCloudinaryReady() || !fileUrl) return null;
  try {
    const parsed = new URL(fileUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    // Expected: /<cloud_name>/<resource_type>/<delivery_type>/[v12345/]<public_id>[.<ext>]
    if (parts.length < 4) return null;
    const resourceType = parts[1]; // 'image' | 'raw' | 'video'
    const deliveryType = parts[2]; // 'upload' | 'authenticated' | 'private'
    let rest = parts.slice(3);
    if (rest[0] && /^v\d+$/.test(rest[0])) {
      rest = rest.slice(1);
    }
    const fullPath = decodeURIComponent(rest.join('/'));
    const extMatch = fullPath.match(/\.([a-zA-Z0-9]+)$/);
    const format = extMatch ? extMatch[1].toLowerCase() : '';
    const publicId =
      resourceType === 'raw'
        ? fullPath
        : extMatch
          ? fullPath.slice(0, -extMatch[0].length)
          : fullPath;

    return cloudinary.utils.private_download_url(publicId, format, {
      resource_type: resourceType,
      type: deliveryType,
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
  } catch {
    return null;
  }
}
