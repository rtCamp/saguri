import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { getCompileCacheDir } from 'node:module';
import type { ParseOutcome, ParseRequest } from './index.ts';

export interface ParserPoolOptions {
  size?: number;
  languageIds?: readonly string[];
}
interface Task {
  request: ParseRequest;
  resolve: (outcome: ParseOutcome) => void;
  reject: (error: Error) => void;
}

export class ParserPool {
  readonly workers: Worker[];
  readonly current = new Map<Worker, Task>();
  readonly idle: Worker[] = [];
  readonly queue: Task[] = [];
  closed = false;
  private closing: Promise<void> | null = null;
  private constructor(workers: Worker[]) {
    this.workers = workers;
    for (const worker of workers) {
      this.idle.push(worker);
      worker.on('message', (data) => {
        if (this.closed || data.type !== 'result') return;
        const task = this.current.get(worker);
        this.current.delete(worker);
        if (!task) return;
        if (data.error) task.reject(new Error(data.error));
        else task.resolve(data.outcome);
        const next = this.queue.shift();
        if (next) this.dispatch(worker, next);
        else this.idle.push(worker);
      });
      worker.on('error', (error) => this.fail(error));
      worker.on('exit', (code) => {
        if (!this.closed) this.fail(new Error(`parser worker exited: ${code}`));
      });
    }
  }
  static async create(url: string | URL, options: ParserPoolOptions = {}): Promise<ParserPool> {
    const size = options.size ?? Math.min(8, Math.max(1, availableParallelism() - 1));
    if (!Number.isInteger(size) || size < 1 || size > 64)
      throw new Error('workers must be an integer between 1 and 64');
    const cache = getCompileCacheDir();
    const workers = Array.from(
      { length: size },
      () =>
        new Worker(url, {
          workerData: { languageIds: options.languageIds },
          ...(cache ? { env: { ...process.env, NODE_COMPILE_CACHE: cache } } : {}),
        }),
    );
    try {
      await Promise.all(
        workers.map(
          (worker) =>
            new Promise<void>((resolve, reject) => {
              const ready = (data: { type: string; error?: string }) => {
                if (data.type !== 'ready') return;
                cleanup();
                if (data.error) reject(new Error(data.error));
                else resolve();
              };
              const failed = (error: Error) => {
                cleanup();
                reject(error);
              };
              const exited = (code: number) =>
                failed(new Error(`parser worker exited before ready: ${code}`));
              const cleanup = () => {
                worker.off('message', ready);
                worker.off('error', failed);
                worker.off('exit', exited);
              };
              worker.on('message', ready);
              worker.once('error', failed);
              worker.once('exit', exited);
            }),
        ),
      );
      return new ParserPool(workers);
    } catch (error) {
      await Promise.all(workers.map((worker) => worker.terminate()));
      throw error;
    }
  }
  parse(request: ParseRequest): Promise<ParseOutcome> {
    if (this.closed) return Promise.reject(new Error('ParserPool is closed'));
    return new Promise((resolve, reject) => {
      const task = { request, resolve, reject };
      const worker = this.idle.pop();
      if (worker) this.dispatch(worker, task);
      else this.queue.push(task);
    });
  }
  dispatch(worker: Worker, task: Task): void {
    this.current.set(worker, task);
    worker.postMessage({ type: 'parse', ...task.request });
  }
  fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const task of [...this.current.values(), ...this.queue.splice(0)]) task.reject(error);
    this.current.clear();
    this.idle.length = 0;
    for (const worker of this.workers) void worker.terminate();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closed) {
      return (this.closing = Promise.all(this.workers.map((worker) => worker.terminate())).then(() => {}));
    }
    this.closed = true;
    const error = new Error('ParserPool closed with pending tasks');
    for (const task of [...this.current.values(), ...this.queue.splice(0)]) task.reject(error);
    this.current.clear();
    this.idle.length = 0;
    // Interrupting a native Tree-sitter callback with terminate() can abort
    // the whole process. Finish the active parse, then release parser handles
    // and the message port in the worker instead.
    return (this.closing = Promise.all(
      this.workers.map(
        (worker) =>
          new Promise<void>((resolve) => {
            worker.once('exit', () => resolve());
            worker.postMessage({ type: 'close' });
          }),
      ),
    ).then(() => {}));
  }
}
