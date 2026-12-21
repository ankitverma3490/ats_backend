import { Router } from 'express';
import {
  isCloudinaryReady,
  uploadBufferToCloudinary,
  uploadMemory,
} from '../config/cloudinary.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';

export const uploadsRouter = Router();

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
