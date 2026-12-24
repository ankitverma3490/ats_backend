import { Router } from 'express';
import {
  getSignedCloudinaryDownloadUrl,
  isCloudinaryReady,
  uploadBufferToCloudinary,
  uploadMemory,
} from '../config/cloudinary.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';

export const uploadsRouter = Router();

// Proxy Cloudinary resume/document previews (handles Cloudinary PDF ACL restrictions cleanly)
uploadsRouter.get(
  '/preview',
  asyncHandler(async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const fileName = String(req.query.fileName || 'resume.pdf')
      .replace(/[\r\n"]/g, '')
      .trim();
    const isDownload = String(req.query.download || '') === '1';

    if (!rawUrl) {
      return res.status(400).json({ error: 'Missing url query parameter.' });
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid file URL.' });
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || '';
    const isAllowedHost =
      parsedUrl.hostname === 'res.cloudinary.com' &&
      (!cloudName || parsedUrl.pathname.startsWith(`/${cloudName}/`));

    if (!isAllowedHost) {
      return res.status(403).json({ error: 'Only configured Cloudinary URLs can be previewed.' });
    }

    let upstream = await fetch(rawUrl);
    if (!upstream.ok && (upstream.status === 401 || upstream.status === 403)) {
      const signedUrl = getSignedCloudinaryDownloadUrl(rawUrl);
      if (signedUrl) {
        upstream = await fetch(signedUrl);
      }
    }

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: `Failed to fetch document from storage (status ${upstream.status}).`,
      });
    }

    const lower = `${fileName} ${rawUrl}`.toLowerCase();
    const fallbackType = lower.includes('.pdf')
      ? 'application/pdf'
      : lower.includes('.docx')
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : lower.includes('.doc')
          ? 'application/msword'
          : 'application/octet-stream';

    const contentType =
      upstream.headers.get('content-type') &&
      !upstream.headers.get('content-type').includes('application/octet-stream')
        ? upstream.headers.get('content-type')
        : fallbackType;

    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${fileName}"`,
    );
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', "frame-ancestors *");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(buffer);
  }),
);

uploadsRouter.use(requireAuth);

uploadsRouter.get('/status', (_req, res) => {
  res.json({
    provider: 'cloudinary',
    configured: isCloudinaryReady(),
  });
});

uploadsRouter.post(
  '/',
  uploadMemory.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Use form field "file".' });
    }

    const folder = String(req.body?.folder || req.query?.folder || 'general')
      .replace(/[^a-zA-Z0-9/_-]/g, '')
      .slice(0, 60);

    const uploaded = await uploadBufferToCloudinary(req.file.buffer, {
      folder: folder || 'general',
      originalName: req.file.originalname,
      resourceType: 'auto',
    });

    return res.status(201).json({
      fileName: req.file.originalname,
      fileType: req.file.mimetype,
      fileSize: `${Math.max(1, Math.round(req.file.size / 1024))} KB`,
      url: uploaded.url,
      publicId: uploaded.publicId,
    });
  }),
);
