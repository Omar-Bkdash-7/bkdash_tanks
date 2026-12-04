import { describe, it, expect } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from './zod-validation.pipe.js';

const bodySchema = z
  .object({
    name: z.string().min(1).max(10),
    amount: z.number().int().positive().optional(),
  })
  .strict();

describe('ZodValidationPipe (schema validation of inputs, M1.7)', () => {
  it('passes the PARSED value through (defaults applied, shape narrowed)', () => {
    const pipe = new ZodValidationPipe(
      bodySchema.extend({ amount: z.number().int().positive().default(5) }),
    );
    expect(pipe.transform({ name: 'widget' })).toEqual({
      name: 'widget',
      amount: 5,
    });
  });

  it('rejects an invalid value with 400 and the per-field issues in details', () => {
    const pipe = new ZodValidationPipe(bodySchema);
    try {
      pipe.transform({ name: '', extra: true });
      expect.unreachable('the pipe must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      const response = (error as BadRequestException).getResponse() as {
        code: string;
        message: string;
        issues: Array<{ path: string; code: string; message: string }>;
      };
      expect(response.code).toBe('body_validation');
      expect(response.message).toBe('Validation failed');
      const issues = response.issues;
      expect(issues.map((issue) => issue.path)).toContain('name');
      // Every issue carries a catalogued discriminator, so the app can place
      // and translate the message without parsing English (P0.2).
      expect(issues.find((issue) => issue.path === 'name')?.code).toBe('too_small');
      // .strict(): zod reports the UNKNOWN key with an empty path and names
      // it in the message.
      const unknownKey = issues.find((issue) => issue.path === '');
      expect(unknownKey?.message).toContain('extra');
      expect(unknownKey?.code).toBe('unrecognized_keys');
    }
  });

  it('reports a MISSING key as required, not as invalid_type', () => {
    const pipe = new ZodValidationPipe(bodySchema);
    try {
      pipe.transform({});
      expect.unreachable('the pipe must throw');
    } catch (error) {
      const response = (error as BadRequestException).getResponse() as {
        issues: Array<{ path: string; code: string }>;
      };
      expect(response.issues.find((issue) => issue.path === 'name')?.code).toBe('required');
    }
  });

  it('reports a wrong-typed value as invalid_type', () => {
    const pipe = new ZodValidationPipe(bodySchema);
    try {
      pipe.transform({ name: 42 });
      expect.unreachable('the pipe must throw');
    } catch (error) {
      const response = (error as BadRequestException).getResponse() as {
        issues: Array<{ path: string; code: string }>;
      };
      expect(response.issues.find((issue) => issue.path === 'name')?.code).toBe('invalid_type');
    }
  });

  it('names the source in the code (query, path) from the argument metadata', () => {
    const pipe = new ZodValidationPipe(bodySchema);
    for (const [type, code] of [
      ['query', 'query_validation'],
      ['param', 'path_validation'],
    ] as const) {
      try {
        pipe.transform({}, { type, data: undefined, metatype: undefined });
        expect.unreachable('the pipe must throw');
      } catch (error) {
        expect(
          (error as BadRequestException).getResponse(),
        ).toMatchObject({ code });
      }
    }
  });

  it('rejects a non-object value instead of crashing on properties', () => {
    const pipe = new ZodValidationPipe(bodySchema);
    expect(() => pipe.transform('not-an-object')).toThrow(BadRequestException);
    expect(() => pipe.transform(null)).toThrow(BadRequestException);
  });
});
