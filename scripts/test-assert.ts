import assert from 'node:assert/strict';

// Keep baseline assertions while using Node's test runner and strict assertions.
export function expect(actual: any, message?: string) {
  const make = (negated: boolean): any => {
    const check = (fn: () => void) => {
      if (negated) assert.throws(fn, assert.AssertionError);
      else fn();
    };
    return {
      get not() {
        return make(!negated);
      },
      toBe: (value: unknown) => check(() => assert.strictEqual(actual, value, message)),
      toEqual: (value: unknown) => check(() => assert.deepStrictEqual(actual, value)),
      toBeNull: () => check(() => assert.strictEqual(actual, null)),
      toBeUndefined: () => check(() => assert.strictEqual(actual, undefined)),
      toBeDefined: () => check(() => assert.notStrictEqual(actual, undefined)),
      toBeTruthy: () => check(() => assert.ok(actual)),
      toBeFalsy: () => check(() => assert.ok(!actual)),
      toHaveLength: (value: number) => check(() => assert.strictEqual(actual.length, value)),
      toContain: (value: any) => check(() => assert.ok(actual.includes(value))),
      toMatch: (value: RegExp) => check(() => assert.match(actual, value)),
      toMatchObject: (value: unknown) => check(() => assert.partialDeepStrictEqual(actual, value)),
      toHaveProperty: (value: string) => check(() => assert.ok(value in actual)),
      toBeGreaterThan: (value: number) => check(() => assert.ok(actual > value)),
      toBeGreaterThanOrEqual: (value: number) => check(() => assert.ok(actual >= value, message)),
      toBeLessThanOrEqual: (value: number) => check(() => assert.ok(actual <= value)),
      toThrow: (value?: RegExp | string) =>
        check(() => {
          if (typeof value === 'string')
            assert.throws(actual, (error: Error) => error.message.includes(value));
          else if (value) assert.throws(actual, value);
          else assert.throws(actual);
        }),
    };
  };
  return make(false);
}
