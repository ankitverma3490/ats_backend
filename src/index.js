import 'dotenv/config';
import { createApp } from './app.js';
import { prisma } from './config/prisma.js';

const PORT = Number(process.env.PORT) || 5000;
const app = createApp();

const server = app.listen(PORT, () => {
  console.log(`[Ashoka ATS API] Running on http://localhost:${PORT} (${process.env.NODE_ENV || 'development'})`);
});

async function shutdown(signal) {
  console.log(`\n[Ashoka ATS API] Received ${signal}. Shutting down gracefully...`);
  server.close(async () => {
    try {
      await prisma.$disconnect();
      console.log('[Ashoka ATS API] Database connection closed.');
      process.exit(0);
    } catch (err) {
      console.error('[Ashoka ATS API] Error during shutdown:', err);
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
