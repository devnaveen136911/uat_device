import { describe, expect, it, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createApp } from '../src/app.js';
import { authenticate, signAccessToken } from '../src/middleware/auth.js';
import { clearMemoryIdempotency, idempotency } from '../src/middleware/idempotency.js';
import { savePhotoBuffer } from '../src/services/photoStore.js';
import { sendOk } from '../src/utils/envelope.js';
import { requestId } from '../src/middleware/requestId.js';

const app = createApp();

describe('Phase 9 server skeleton', () => {
  it('GET /api/v1/health returns contract envelope and echoes X-Request-Id', async () => {
    const res = await request(app)
      .get('/api/v1/health')
      .set('X-Request-Id', 'req-test-1234');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-test-1234');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveProperty('db');
    expect(res.body.data).toHaveProperty('version', '1.0.0');
    expect(res.body.data).toHaveProperty('vendorMode', 'fake');
  });

  it('unknown route returns 404 contract envelope with requestId', async () => {
    const res = await request(app).get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(typeof res.body.requestId).toBe('string');
  });

  it('serves a saved live photo only with a valid signed URL', async () => {
    const saved = await savePhotoBuffer({
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      mimeType: 'image/jpeg',
      kind: 'selfie',
    });

    const okRes = await request(app).get(saved.url);
    expect(okRes.status).toBe(200);
    expect(okRes.headers['content-type']).toContain('image/jpeg');
    expect(okRes.headers['cross-origin-resource-policy']).toBe('cross-origin');

    const badSig = await request(app).get(`/api/v1/photos/${saved.photoId}?exp=9999999999&sig=bad`);
    expect(badSig.status).toBe(403);
    expect(badSig.body.code).toBe('FORBIDDEN');
  });

  it('rejects missing bearer token and accepts valid access token', async () => {
    const sub = express();
    sub.use(requestId);
    sub.get('/protected', authenticate, (req, res) => sendOk(res, req.retailer));

    const noTok = await request(sub).get('/protected');
    expect(noTok.status).toBe(401);
    expect(noTok.body.code).toBe('UNAUTHENTICATED');

    const token = signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' });
    const withTok = await request(sub)
      .get('/protected')
      .set('Authorization', `Bearer ${token}`);
    expect(withTok.status).toBe(200);
    expect(withTok.body.data.retailerCode).toBe('NDP-R-1045');
  });

  describe('idempotency middleware', () => {
    let calls;
    let sub;

    beforeEach(() => {
      clearMemoryIdempotency();
      calls = 0;
      sub = express();
      sub.use(requestId);
      sub.use(express.json());
      sub.post('/create', idempotency({ required: true, useMemoryOnly: true }), (req, res) => {
        calls += 1;
        return sendOk(res, { calls, echo: req.body.name }, 201);
      });
    });

    it('replays stored response for same key + body, rejects different body with 409', async () => {
      const r1 = await request(sub)
        .post('/create')
        .set('Idempotency-Key', 'idem-abc-1')
        .send({ name: 'test' });
      expect(r1.status).toBe(201);
      expect(r1.body.data.calls).toBe(1);

      const r2 = await request(sub)
        .post('/create')
        .set('Idempotency-Key', 'idem-abc-1')
        .send({ name: 'test' });
      expect(r2.status).toBe(201);
      expect(r2.headers['x-idempotent-replay']).toBe('true');
      expect(r2.body.data.calls).toBe(1);
      expect(calls).toBe(1);

      const r3 = await request(sub)
        .post('/create')
        .set('Idempotency-Key', 'idem-abc-1')
        .send({ name: 'different' });
      expect(r3.status).toBe(409);
      expect(r3.body.code).toBe('STEP_NOT_ALLOWED');
    });
  });
});
