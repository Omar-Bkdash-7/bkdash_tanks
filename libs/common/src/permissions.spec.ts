import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, PERMISSIONS, isPermission } from './permissions.js';

/**
 * The catalog is pinned to docs/design/04-auth.md verbatim — this literal is
 * the test that the constant catalog never drifts from the design file
 * ("constants in code" does not mean "constants in two places").
 */
const DESIGN_CATALOG = {
  users: ['users:manage'],
  inventory: ['inventory:read', 'inventory:write', 'inventory:adjust'],
  procurement: ['procurement:read', 'procurement:write', 'procurement:pay'],
  production: ['production:read', 'production:write'],
  sales: [
    'sales:read',
    'sales:write',
    'sales:confirm',
    'sales:pay',
    'sales:void',
    'sales:override-credit',
    'sales:override-price',
  ],
  hr: ['hr:read', 'hr:write', 'payroll:approve', 'payroll:pay'],
  finance: ['finance:read', 'finance:write', 'rates:write'],
  reports: ['reports:read', 'costs:read', 'audit:read'],
} as const;

describe('permission catalog (docs/design/04-auth.md)', () => {
  it('matches the design catalog exactly, module by module', () => {
    expect(PERMISSIONS).toEqual(DESIGN_CATALOG);
  });

  it('exposes every permission exactly once in the flat list', () => {
    const designFlat = Object.values(DESIGN_CATALOG).flat();
    expect(ALL_PERMISSIONS).toEqual(designFlat);
    expect(new Set(ALL_PERMISSIONS).size).toBe(ALL_PERMISSIONS.length);
  });

  it('formats every permission as <word(-word)*>:<word(-word)*>', () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(permission).toMatch(/^[a-z]+(-[a-z]+)*:[a-z]+(-[a-z]+)*$/);
    }
  });

  it('keeps costs:read — the margin-visibility key — in the catalog', () => {
    // 04-auth.md: without `costs:read`, unitCostBase and cogsBase are hidden.
    expect(isPermission('costs:read')).toBe(true);
  });

  describe('isPermission', () => {
    it('accepts every catalog permission', () => {
      for (const permission of ALL_PERMISSIONS) {
        expect(isPermission(permission)).toBe(true);
      }
    });

    it('rejects invented, malformed and case-mismatched strings', () => {
      expect(isPermission('sales:fly')).toBe(false);
      expect(isPermission('SALES:READ')).toBe(false);
      expect(isPermission('sales')).toBe(false);
      expect(isPermission(':read')).toBe(false);
      expect(isPermission('')).toBe(false);
    });
  });
});
