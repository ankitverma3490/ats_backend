import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { prisma } from './config/prisma.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { atsRouter } from './routes/ats.routes.js';
import { authRouter } from './routes/auth.routes.js';
import { masterRouter } from './routes/master.routes.js';
import { publicRouter } from './routes/public.routes.js';
import { uploadsRouter } from './routes/uploads.routes.js';
import { workspacesRouter } from './routes/workspaces.routes.js';

export function createApp() {
  const app = express();

  const allowedOrigins = (
    process.env.CLIENT_URL || 'http://localhost:5173,http://localhost:3000'
  )
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  for (const extraOrigin of [
    'http://localhost:3000',
    'http://localhost:3001',
    'https://www.teamaxcafe.in',
    'https://teamaxcafe.in',
    'https://www.styluxe.in',
    'https://styluxe.in',
  ]) {
    if (!allowedOrigins.includes(extraOrigin)) {
      allowedOrigins.push(extraOrigin);
    }
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`CORS blocked for origin: ${origin}`));
      },
      credentials: true,
    }),
  );

  app.use(helmet());
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.get('/', (_req, res) => {
    res.json({
      service: 'Ashoka Group ATS Backend API',
      status: 'running',
      health: '/api/health',
    });
  });

  app.get('/api/health', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({
        status: 'ok',
        service: 'ashoka-group-ats-api',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: 'degraded',
        service: 'ashoka-group-ats-api',
        database: 'disconnected',
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.use('/api/public/careers', publicRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/workspaces', workspacesRouter);
  app.use('/api/master', masterRouter);
  app.use('/api/ats', atsRouter);
  app.use('/api/uploads', uploadsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
