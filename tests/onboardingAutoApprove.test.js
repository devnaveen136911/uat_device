import { describe, expect, it } from 'vitest';
import { resolveOnboardingStatus } from '../src/routes/onboarding.routes.js';

describe('Onboarding 3s auto-approve safety guard', () => {
  const oldApp = { status: 'UNDER_REVIEW', submitted_at: new Date(Date.now() - 10_000) };
  const freshApp = { status: 'UNDER_REVIEW', submitted_at: new Date(Date.now() - 500) };

  it('auto-approves after 3s when VENDOR_MODE=fake and NODE_ENV is not production', () => {
    const devFake = { NODE_ENV: 'development', isProd: false, VENDOR_MODE: 'fake' };
    expect(resolveOnboardingStatus(freshApp, devFake)).toBe('UNDER_REVIEW');
    expect(resolveOnboardingStatus(oldApp, devFake)).toBe('APPROVED');
  });

  it('never auto-approves in production even if VENDOR_MODE=fake', () => {
    expect(resolveOnboardingStatus(oldApp, { NODE_ENV: 'production', isProd: false, VENDOR_MODE: 'fake' })).toBe('UNDER_REVIEW');
    expect(resolveOnboardingStatus(oldApp, { NODE_ENV: 'development', isProd: true, VENDOR_MODE: 'fake' })).toBe('UNDER_REVIEW');
  });

  it('never auto-approves when VENDOR_MODE=real', () => {
    expect(resolveOnboardingStatus(oldApp, { NODE_ENV: 'development', isProd: false, VENDOR_MODE: 'real' })).toBe('UNDER_REVIEW');
  });

  it('leaves non-UNDER_REVIEW statuses untouched', () => {
    const rejected = { status: 'REJECTED', submitted_at: oldApp.submitted_at };
    expect(resolveOnboardingStatus(rejected, { NODE_ENV: 'development', isProd: false, VENDOR_MODE: 'fake' })).toBe('REJECTED');
  });
});
