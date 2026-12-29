import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateOtpForEnv } from '../src/routes/auth.routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_MODULE_URL = pathToFileURL(path.resolve(__dirname, '../src/config/env.js')).href;

describe('FAKE_OTP_CODE safety guards', () => {
  it('uses FAKE_OTP_CODE only when OTP_MODE=fake and NODE_ENV is not production', () => {
    const fakeCfg = {
      NODE_ENV: 'development',
      isProd: false,
      VENDOR_MODE: 'fake',
      OTP_MODE: 'fake',
      FAKE_OTP_CODE: '123456',
    };
    expect(generateOtpForEnv(fakeCfg)).toBe('123456');

    // Never in production even if accidentally passed
    const prodCfg = { ...fakeCfg, NODE_ENV: 'production', isProd: true };
    const results = new Set(Array.from({ length: 10 }, () => generateOtpForEnv(prodCfg)));
    expect(results.size).toBeGreaterThan(1);

    // Never when OTP_MODE=real with Smartflo configured
    const realCfg = {
      ...fakeCfg,
      OTP_MODE: 'real',
      SMARTFLO_BASE_URL: 'https://omni.example.invalid',
      SMARTFLO_API_TOKEN: 'tok',
      SMARTFLO_SMS_SENDER_ID: 'NMRFIN',
      SMARTFLO_SMS_DLT_ENTITY_ID: '123',
      SMARTFLO_SMS_DLT_TEMPLATE_ID: '456',
      SMARTFLO_WA_OTP_TEMPLATE: 'otp_auth',
      SMARTFLO_WA_OTP_LANG: 'en',
    };
    const realResults = new Set(Array.from({ length: 10 }, () => generateOtpForEnv(realCfg)));
    expect(realResults.size).toBeGreaterThan(1);
  });

  it('refuses to start when NODE_ENV=production and FAKE_OTP_CODE is set', () => {
    let failed = false;
    let errOutput = '';
    try {
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', `import '${ENV_MODULE_URL}'`],
        {
          env: {
            ...process.env,
            NODE_ENV: 'production',
            JWT_SECRET: 'test-jwt-secret-value-for-guard-check',
            PHOTO_URL_SECRET: 'test-photo-secret-value-for-guard-check',
            FAKE_OTP_CODE: '123456',
          },
          stdio: 'pipe',
        },
      );
    } catch (err) {
      failed = true;
      errOutput = String(err.stderr || err.message || '');
    }
    expect(failed).toBe(true);
    expect(errOutput).toContain('FAKE_OTP_CODE');
  });
});
