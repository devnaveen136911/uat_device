import { describe, expect, it, vi } from 'vitest';
import {
  assertOpsAllowed,
  opsApproveTvr,
  opsCompletePayout,
  opsFailTvr,
} from '../src/services/opsService.js';

function makeDeps(file) {
  const events = [];
  const notifications = [];
  const updates = [];
  return {
    events,
    notifications,
    updates,
    deps: {
      findLoanByFileNo: vi.fn(async (no) => (no === file.file_no ? file : null)),
      updateLoanFileFields: vi.fn(async (args) => { updates.push(args); return file; }),
      appendLoanEvent: vi.fn(async (ev) => { events.push(ev); }),
      createNotificationRow: vi.fn(async (n) => { notifications.push(n); return n; }),
    },
  };
}

describe('Ops CLI service (TVR & Payout)', () => {
  it('refuses to run in production unless --force is passed', () => {
    expect(() => assertOpsAllowed({ isProd: true, force: false })).toThrow(/production/i);
    expect(() => assertOpsAllowed({ isProd: true, force: true })).not.toThrow();
    expect(() => assertOpsAllowed({ isProd: false, force: false })).not.toThrow();
  });

  it('tvr approve writes loan_event + notification', async () => {
    const file = { file_no: 'NDP-5001', retailer_id: 1, customer_name: 'Ravi', loan_amount: 12000, current_step: 14 };
    const ctx = makeDeps(file);
    const res = await opsApproveTvr({ fileNo: 'NDP-5001', deps: ctx.deps });
    expect(res.tvrApproved).toBe(true);
    expect(ctx.events[0].eventType).toBe('TVR_APPROVED');
    expect(ctx.events[0].actorType).toBe('OPS');
    expect(ctx.notifications[0].title).toContain('TVR approved');
  });

  it('tvr fail writes reason, loan_event + notification', async () => {
    const file = { file_no: 'NDP-5001', retailer_id: 1, customer_name: 'Ravi', loan_amount: 12000, current_step: 14 };
    const ctx = makeDeps(file);
    const res = await opsFailTvr({ fileNo: 'NDP-5001', reason: 'Phone unreachable', deps: ctx.deps });
    expect(res.tvrApproved).toBe(false);
    expect(res.reason).toBe('Phone unreachable');
    expect(ctx.events[0].eventType).toBe('TVR_FAILED');
    expect(ctx.notifications[0].body).toContain('Phone unreachable');
  });

  it('payout completes file with UTR, loan_event + notification', async () => {
    const file = { file_no: 'NDP-5001', retailer_id: 1, customer_name: 'Ravi', loan_amount: 12000, current_step: 14 };
    const ctx = makeDeps(file);
    const res = await opsCompletePayout({ fileNo: 'NDP-5001', utr: 'UTR999888', deps: ctx.deps });
    expect(res.utr).toBe('UTR999888');
    expect(res.status).toBe('approved');
    expect(ctx.events[0].eventType).toBe('PAYOUT_COMPLETED');
    expect(ctx.notifications[0].body).toContain('UTR999888');
  });
});
