import { describe, expect, it } from 'vitest';
import { isAllowedRedirect } from '../src/services/kycService.js';

const cfg = { CORS_ORIGINS: ['https://uat.dealer.namra.in'], relaxLimits: true };
const link = 'https://red-blue-cat.trycloudflare.com';
const host = 'red-blue-cat.trycloudflare.com';

describe('Return page after DigiLocker', () => {
  it('accepts our own address, and the phone test link only on the laptop and only for itself', () => {
    expect(isAllowedRedirect('https://uat.dealer.namra.in/kyc-return', { cfg })).toBe(true);
    expect(isAllowedRedirect(`${link}/kyc-return`, { cfg, host })).toBe(true);
    expect(isAllowedRedirect(`${link}/kyc-return`, { cfg, host: 'other.trycloudflare.com' })).toBe(false);
    expect(isAllowedRedirect(`${link}/kyc-return`, { cfg: { ...cfg, relaxLimits: false }, host })).toBe(false);
    expect(isAllowedRedirect('https://evil.example/x', { cfg, host: 'evil.example' })).toBe(false);
    expect(isAllowedRedirect('https://a.trycloudflare.com.evil.example/x', { cfg, host: 'a.trycloudflare.com.evil.example' })).toBe(false);
    expect(isAllowedRedirect(`http://${host}/x`, { cfg, host })).toBe(false);
  });
});
