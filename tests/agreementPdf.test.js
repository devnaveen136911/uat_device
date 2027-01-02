import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const ID = 'es_00000000-0000-4000-8000-000000000001';
const signed = vi.hoisted(() => ({ 7: { esign_session_id: 'es_00000000-0000-4000-8000-000000000001' }, 8: { esign_session_id: 'es_00000000-0000-4000-8000-000000000002' } }));

vi.mock('../src/repositories/onboardingRepo.js', async (orig) => ({
  ...(await orig()),
  getSignedAgreementSession: vi.fn(async (retailerId) => signed[retailerId] || null),
}));
vi.mock('../src/repositories/authRepo.js', async (orig) => ({
  ...(await orig()),
  getTokenState: vi.fn(async () => ({ token_version: 0, is_active: 1, status: 'APPROVED' })),
}));

const { env } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');
const { signAccessToken } = await import('../src/middleware/auth.js');
const { saveSignedAgreement } = await import('../src/services/dealerAgreement.js');

describe('GET /retailer/agreement', async () => {
  const before = env.UPLOAD_DIR;
  env.UPLOAD_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'agr-'));
  await saveSignedAgreement({ esignSessionId: ID, pdf: Buffer.from('%PDF-1.7 signed copy') });
  afterAll(async () => {
    await fs.rm(env.UPLOAD_DIR, { recursive: true, force: true });
    env.UPLOAD_DIR = before;
  });
  const get = (retailerId) => {
    const r = request(createApp()).get('/api/v1/retailer/agreement');
    return retailerId ? r.set('Authorization', `Bearer ${signAccessToken({ retailerId, retailerCode: `NDP-R-${retailerId}`, loginId: 'x', tv: 0 })}`) : r;
  };

  it('gives the logged-in shop its own signed PDF, never cached', async () => {
    const res = await get(7);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.toString()).toBe('%PDF-1.7 signed copy');
  });
  it('gives nothing without login, without a signed agreement or without the file', async () => {
    expect((await get()).status).toBe(401);
    expect((await get(9)).body).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect((await get(8)).body).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
});
