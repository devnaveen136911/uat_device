import { createApp } from './app.js';
import { APP_VERSION, env } from './config/env.js';
import { logger } from './config/logger.js';
import { getKycModes } from './integrations/modes.js';
import { pingDb } from './db/pool.js';

const app = createApp();

app.listen(env.PORT, async () => {
  const dbUp = await pingDb();
  logger.info({
    msg: 'Device Finance server started',
    port: env.PORT,
    version: APP_VERSION,
    db: dbUp ? 'up' : 'down',
    vendorMode: env.VENDOR_MODE,
    kycModes: getKycModes(),
    uploadDir: env.UPLOAD_DIR,
  });
});
