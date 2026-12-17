import { HttpClient } from '../transport/http-client.js';
import { openStudioConnection, type withStudioEditSession } from '../studio/mcp.js';
import { AppError } from '../core/errors.js';
import { getAssets, searchAssets, type AssetSearchOptions } from './search.js';
import { insertAssets, type InsertOptions } from './insert.js';

export type ToolboxRequest =
  | { op: 'search'; query: string; options: AssetSearchOptions }
  | { op: 'get'; ids: string[] }
  | { op: 'insert'; ids: string[]; options: Omit<InsertOptions, 'signal'> };

export type ToolboxResults = {
  search: Awaited<ReturnType<typeof searchAssets>>;
  get: Awaited<ReturnType<typeof getAssets>>;
  insert: Awaited<ReturnType<typeof insertAssets>>;
};

// MCP has one outstanding JSON-RPC request slot. Serialize only Studio work.
export class StudioPool {
  private tail = Promise.resolve();
  private connection?: Awaited<ReturnType<typeof openStudioConnection>>;
  private lifetime?: AbortController;
  constructor(private open = openStudioConnection) {}
  dispose() {
    this.lifetime?.abort();
    this.connection?.dispose();
    this.connection = undefined;
  }
  connect: typeof withStudioEditSession = (place, signal, run) => {
    const work = this.tail.then(async () => {
      if (signal.aborted) throw new AppError('CANCELLED', 'Operation cancelled.');
      const cancel = () => this.lifetime?.abort();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (!this.connection || this.connection.closed) {
          this.dispose();
          this.lifetime = new AbortController();
          this.connection = await this.open(this.lifetime.signal);
        }
        return await this.connection.run(place, run);
      } finally {
        signal.removeEventListener('abort', cancel);
        if (signal.aborted || this.connection?.closed) this.dispose();
      }
    });
    this.tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
}

export async function executeToolbox(request: ToolboxRequest, signal: AbortSignal, pool?: StudioPool) {
  // Node fetch shares its per-origin socket pool in this process. Keep cancellation per call.
  const http = new HttpClient({ signal, intervalMs: 125 });
  switch (request.op) {
    case 'search':
      return searchAssets(http, request.query, request.options);
    case 'get':
      return getAssets(http, request.ids);
    case 'insert':
      return insertAssets(request.ids, { ...request.options, signal }, pool?.connect);
    default:
      throw new AppError('ARGUMENT_ERROR', 'Unknown toolbox request.');
  }
}
