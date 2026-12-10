import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AdminGuard, AdminRateLimit } from '../src/admin/guard';
import { BetaAdminController } from '../src/beta/module';
import { OperationsController } from '../src/hardening/operations';
describe('staff controllers', () => {
  it.each([['internal/beta', BetaAdminController], ['internal/operations', OperationsController]])('%s is staff-only and rate limited', (_name, controller) => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, controller) as unknown[];
    expect(guards).toEqual(expect.arrayContaining([AdminGuard, AdminRateLimit]));
  });
});
