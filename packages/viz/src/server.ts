import { createServer } from 'node:http';
import type { GraphDb } from '@saguri/core';
import * as q from '@saguri/query';
import type { Registry } from '@saguri/registry';

import { PAGE } from './client.ts';

/**
 * The visualizer.
 *
 * Edge colours and traversal weights come from the registry, so a kind
 * contributed by a pack renders correctly without touching this file. In prototype
 * the colour table is hardcoded in the client, so any new edge type is
 * invisible.
 */

export interface VizOptions {
  db: GraphDb;
  registry: Registry;
  port: number;
  host?: string;
}

export interface VizHandle {
  url: string;
  stop: () => void;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

export function buildApi(db: GraphDb, registry: Registry) {
  // Built once: the packs are fixed for the lifetime of the server.
  const vocabulary = registry.vocabularyByLanguage();
  return {
    /** Vocabulary, so the client renders pack-contributed kinds correctly. */
    kinds: () => ({
      edges: registry.edgeKinds(),
      symbols: registry.symbolKinds(),
      frameworks: registry.vocabularies(),
    }),

    status: () => q.status(db),

    search: (text: string, limit: number) => q.search(db, text, limit),

    node: (id: string) => {
      const symbol = q.getSymbol(db, id);
      if (!symbol) return null;
      return {
        symbol,
        callers: q.callers(db, id, { limit: 30, minConfidence: 0 }),
        callees: q.callees(db, id, { limit: 30, minConfidence: 0 }),
      };
    },

    /**
     * A neighbourhood around one symbol.
     *
     * Bounded by depth and by a frontier cap inside the recursive term rather
     * than on the result set -- measured 6x cheaper on a 1.7M-edge graph.
     */
    subgraph: (id: string, depth: number, minConfidence: number) => {
      const rows = db.db
        .prepare(
          `WITH RECURSIVE around(id, depth) AS (
             SELECT ?, 0
             UNION
             SELECT CASE WHEN e.src = a.id THEN e.dst ELSE e.src END, a.depth + 1
               FROM around a
               JOIN edges e ON (e.src = a.id OR e.dst = a.id)
              WHERE a.depth < ? AND e.confidence >= ?
              LIMIT 3000
           )
           SELECT a.id, a.depth FROM around a`,
        )
        .all(id, Math.min(4, Math.max(1, depth)), minConfidence) as { id: string; depth: number }[];

      const ids = rows.map((r) => r.id);
      if (ids.length === 0) return { nodes: [], edges: [] };
      const marks = ids.map(() => '?').join(',');

      const nodes = db.db
        .prepare(
          `SELECT s.id, s.name, s.qname, s.kind, f.path, s.line_start AS line
             FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id IN (${marks})
           UNION ALL
           SELECT en.id, en.name, en.name, en.kind, '<' || en.framework || '>', 0
             FROM entities en WHERE en.id IN (${marks})`,
        )
        .all(...ids, ...ids) as unknown[];

      const edges = db.db
        .prepare(
          `SELECT src, dst, type, confidence, weight FROM edges
            WHERE src IN (${marks}) AND dst IN (${marks})`,
        )
        .all(...ids, ...ids) as unknown[];

      const depths = Object.fromEntries(rows.map((r) => [r.id, r.depth]));
      return { nodes, edges, depths, root: id, truncated: ids.length >= 3000 };
    },

    /** Hook entities with their handler counts -- the framework-level view. */
    hooks: (limit: number) =>
      db.db
        .prepare(
          `SELECT en.id, en.framework, en.kind, en.name,
                  (SELECT count(*) FROM edges e WHERE e.src = en.id AND e.type LIKE '%:dispatches') AS handlers,
                  (SELECT count(*) FROM edges e WHERE e.dst = en.id AND e.type LIKE '%:fires') AS fires,
                  json_extract(en.meta,'$.pattern') AS pattern
             FROM entities en
            ORDER BY handlers DESC, fires DESC, en.name
            LIMIT ?`,
        )
        .all(limit),

    /**
     * Where the packs are still blind: the most common unresolved names, split
     * by whether a definition could exist in the repository at all. Prototype has no
     * equivalent -- it drops unresolved references entirely, so there is
     * nothing to inspect.
     */
    blindSpots: (limit: number, category?: q.RefClass) => ({
      breakdown: q.unresolvedBreakdown(db, vocabulary),
      confidence: q.confidenceSplit(db),
      ...q.blindSpots(db, vocabulary, { limit, ...(category ? { category } : {}) }),
    }),
  };
}

export function handle(request: Request, api: ReturnType<typeof buildApi>): Response {
  const url = new URL(request.url);
  const path = url.pathname;
  const num = (key: string, fallback: number) => {
    const raw = Number(url.searchParams.get(key));
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  };

  if (path === '/' || path === '/index.html') {
    return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  if (path === '/api/kinds') return json(api.kinds());
  if (path === '/api/status') return json(api.status());
  if (path === '/api/search') return json(api.search(url.searchParams.get('q') ?? '', num('limit', 30)));
  if (path === '/api/hooks') return json(api.hooks(num('limit', 100)));
  if (path === '/api/blind-spots') {
    const raw = url.searchParams.get('category');
    const category =
      raw === 'builtin' || raw === 'global' || raw === 'platform' || raw === 'dependency' ||
      raw === 'undeclared' || raw === 'unknown'
        ? raw
        : undefined;
    return json(api.blindSpots(num('limit', 40), category));
  }

  if (path.startsWith('/api/node/')) {
    const found = api.node(decodeURIComponent(path.slice('/api/node/'.length)));
    return found ? json(found) : json({ error: 'not found' }, 404);
  }
  if (path.startsWith('/api/subgraph/')) {
    const id = decodeURIComponent(path.slice('/api/subgraph/'.length));
    const conf = Number(url.searchParams.get('min_confidence') ?? '0.5');
    return json(api.subgraph(id, num('depth', 2), Number.isFinite(conf) ? conf : 0.5));
  }

  return json({ error: 'not found' }, 404);
}

export function serveViz(options: VizOptions): VizHandle {
  const api = buildApi(options.db, options.registry);
  const host = options.host ?? '127.0.0.1';
  const server = createServer(async (request, reply) => {
    try {
      const response = handle(new Request(`http://${host}:${options.port}${request.url ?? '/'}`), api);
      reply.writeHead(response.status, Object.fromEntries(response.headers));
      reply.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      reply.writeHead(500, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ error: (error as Error).message }));
    }
  });
  server.listen(options.port, host);
  return { url: `http://${host}:${options.port}`, stop: () => { server.closeAllConnections(); server.close(); } };
}
