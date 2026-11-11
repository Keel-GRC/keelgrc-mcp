/**
 * Library entry (`keelgrc-mcp/server`): build a Keel MCP server without a transport.
 *
 * `createKeelMcpServer` registers the workspace tools in `./tools.ts`, bound to one API
 * key. `registerPublicTools` adds the three no-account crosswalk tools in
 * `./public-tools.ts`, and `createPublicMcpServer` builds a server with only those. The
 * stdio binary (`src/index.ts`) and the hosted endpoint at https://app.keelgrc.com/mcp
 * register the same tools, so the two cannot offer different capabilities.
 *
 * Nothing here reads the environment or the filesystem, so it bundles into a
 * Cloudflare Worker. The caller supplies the version (the hosted server reads it from
 * this package's package.json, which is exported for that).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createKeelFetch, type KeelClientOptions } from './api.js';
import { registerTools } from './tools.js';
import { registerPublicTools, type DatasetSource, type PublicToolLinks } from './public-tools.js';
import { publishedDatasetSource } from './public-dataset.js';

export type { KeelClientOptions, KeelFetch } from './api.js';
export { createKeelFetch } from './api.js';
export {
  registerPublicTools,
  PUBLIC_TOOL_NAMES,
  PUBLIC_DATASET_LICENSE,
  type CrosswalkControl,
  type CrosswalkDataset,
  type DatasetSource,
  type PublicToolLinks,
} from './public-tools.js';
export { publishedDatasetSource, fromPublished, PUBLISHED_DATASET_URL } from './public-dataset.js';

export interface KeelMcpServerOptions extends KeelClientOptions {
  /** Reported in the MCP handshake as `serverInfo.version`. */
  version: string;
}

export function createKeelMcpServer(opts: KeelMcpServerOptions): McpServer {
  const server = new McpServer({ name: 'keel', version: opts.version });
  registerTools(server, createKeelFetch(opts));
  return server;
}

export const DEFAULT_LINKS: PublicToolLinks = { site: 'https://keelgrc.com', app: 'https://app.keelgrc.com' };

export interface PublicMcpServerOptions {
  version: string;
  /** Where the dataset comes from. Defaults to the published JSON on keelgrc.com. */
  dataset?: DatasetSource;
  links?: PublicToolLinks;
}

export function createPublicMcpServer(opts: PublicMcpServerOptions): McpServer {
  const server = new McpServer({ name: 'keel', version: opts.version });
  registerPublicTools(server, opts.dataset ?? publishedDatasetSource(), opts.links ?? DEFAULT_LINKS);
  return server;
}
