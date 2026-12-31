import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Registry, definePack } from '@saguri/registry';
import { ingestionStamp } from './preflight.ts';

const pack = (version: string) =>
  new Registry([
    definePack({
      id: 'host',
      name: 'Host',
      description: 'test platform',
      platforms: [
        {
          id: 'host',
          label: 'Host',
          language: 'php',
          version,
          markers: ['host_hook'],
          declarations: () => new Map(),
        },
      ],
    }),
  ]);

test('a new platform catalog version invalidates the pipeline stamp, so an unchanged repository re-resolves', () => {
  assert.equal(ingestionStamp(pack('1')).pipeline, ingestionStamp(pack('1')).pipeline);
  assert.notEqual(ingestionStamp(pack('1')).pipeline, ingestionStamp(pack('2')).pipeline);
});
