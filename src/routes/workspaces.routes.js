import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';

export const workspacesRouter = Router();

workspacesRouter.use(requireAuth);

workspacesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const workspaces = await prisma.workspace.findMany({
      orderBy: { createdAt: 'asc' },
    });
    res.json({ workspaces });
  }),
);
