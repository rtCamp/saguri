import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

async function constructs(source: string, from: string): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'sgr-php-lists-'));
  try {
    writeFileSync(join(root, 'main.php'), source);
    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    return (
      db.db
        .prepare(
          `SELECT d.qname FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
      WHERE s.qname = ? AND e.type = 'constructs' ORDER BY d.qname`,
        )
        .all(from) as { qname: string }[]
    ).map((row) => row.qname);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CLASSES = `class Alpha {} class Beta {} class Gamma {}`;

describe('class lists handed to a loader', () => {
  test('a constant list passed as an argument is constructed by the caller', async () => {
    expect(
      await constructs(
        `<?php ${CLASSES}
final class Main {
	public const CLASSES = [ Alpha::class, Beta::class ];
	protected function __construct() { $this->load( self::CLASSES ); }
	protected function load( array $classes ) { foreach ( $classes as $c ) { new $c(); } }
}`,
        'Main::__construct',
      ),
    ).toEqual(['Alpha', 'Beta']);
  });

  test('a returned list and an inline list are references too; a callable array is not', async () => {
    const source = `<?php ${CLASSES}
final class Module {
	protected function get_classes(): array { return [ Gamma::class ]; }
	public function boot() { boot_all( [ Alpha::class, Beta::class ] ); add_action( 'init', [ Gamma::class, 'run' ] ); }
}`;
    expect(await constructs(source, 'Module::get_classes')).toEqual(['Gamma']);
    expect(await constructs(source, 'Module::boot')).toEqual(['Alpha', 'Beta']);
  });
});
