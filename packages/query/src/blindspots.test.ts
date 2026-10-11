import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { classifyUnresolved, type Vocabulary } from './index.ts';

const vocabulary: Vocabulary = new Map([
  ['php', { builtins: new Set(['sprintf']), globals: new Set(['parent']) }],
  ['javascript', { builtins: new Set(['parseInt']), globals: new Set(['Math', '$']) }],
]);

describe('classifyUnresolved', () => {
  test('a bare builtin call is not a gap', () => {
    expect(classifyUnresolved(vocabulary, 'php', 'sprintf', null)).toBe('builtin');
  });

  test('a call on a runtime global is external, whatever the method is called', () => {
    // `round` is also a repository-plausible name; the receiver settles it.
    expect(classifyUnresolved(vocabulary, 'javascript', 'round', 'Math')).toBe('global');
    expect(classifyUnresolved(vocabulary, 'javascript', 'extend', '$')).toBe('global');
  });

  test('a call on an unknown receiver stays unknown', () => {
    expect(classifyUnresolved(vocabulary, 'javascript', 'save', 'repo')).toBe('unknown');
  });

  test('an unlisted name is unknown, never quietly excused', () => {
    expect(classifyUnresolved(vocabulary, 'php', 'wp_insert_post', null)).toBe('unknown');
  });

  test('a language with no vocabulary classifies as unknown rather than guessing', () => {
    expect(classifyUnresolved(vocabulary, 'ruby', 'puts', null)).toBe('unknown');
    expect(classifyUnresolved(vocabulary, null, 'puts', null)).toBe('unknown');
  });
});
