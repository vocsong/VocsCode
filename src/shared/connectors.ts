import type { McpServerDef } from './mcp-types';

// Reviewed 2026-12-29 against publisher-hosted MCP initialize responses or RFC 9728
// protected resource + RFC 8414 issuer metadata. Never ingest executable registry data.
export interface Connector {
  id: string;
  name: string;
  publisher: string;
  category: string;
  description: string;
  url: string;
  source: string;
  scope?: string;
  tokenEndpoint?: string;
}

// Only first-party issuers advertising public refresh grants, checked against their metadata.
const refreshPaths = new Map([
  ['Notion', '/token'], ['Linear', '/token'], ['Wix', '/token'], ['Intercom', '/token'],
  ['Amplitude', '/token'], ['Neon', '/api/token'], ['Netlify', '/oauth-server/token'],
  ['Sentry', '/oauth/token'], ['Retool', '/api/oauth2/token'], ['Sanity', '/token'],
  ['Cloudflare', '/token'], ['Cloudinary', '/token'], ['Fireflies', '/token'], ['beehiiv', '/token']
]);

function hosted(name: string, publisher: string, category: string, description: string, host: string, scope?: string): Connector {
  const url = `https://${host}`;
  return { id: `connect-${name.toLowerCase().replaceAll(' ', '-')}`, name, publisher, category, description, url, scope,
    tokenEndpoint: scope && refreshPaths.has(name) ? new URL(String(refreshPaths.get(name)), url).href : undefined,
    source: scope ? `${new URL(url).origin}/.well-known/oauth-authorization-server` : url };
}

export const connectors: Connector[] = [
  hosted('Cloudinary', 'Cloudinary', 'Design', 'Analyze media assets in your image and video library.', 'mcp.cloudinary.com/mcp', 'media_analysis'),
  hosted('Fireflies', 'Fireflies.ai', 'Collaboration', 'Read AskFred results from your team’s meetings.', 'mcp.fireflies.ai/mcp', 'askfred.read'),
  hosted('beehiiv', 'beehiiv', 'Productivity', 'Check newsletter publications and subscriber activity.', 'mcp.beehiiv.com/mcp', 'read'),
  hosted('Notion', 'Notion', 'Productivity', 'Find team pages and work with shared documents.', 'mcp.notion.com/mcp', 'default'),
  hosted('DeepWiki', 'Cognition', 'Development', 'Ask how a public GitHub repository works.', 'mcp.deepwiki.com/mcp'),
  hosted('Linear', 'Linear', 'Collaboration', 'Look up issues, projects and priorities across your team.', 'mcp.linear.app/mcp', 'read'),
  hosted('Exa', 'Exa', 'Search', 'Search the web for current sources and code examples.', 'mcp.exa.ai/mcp'),
  hosted('Hugging Face', 'Hugging Face', 'Data', 'Explore public models, datasets and research papers.', 'huggingface.co/mcp'),
  hosted('ClickUp', 'ClickUp', 'Productivity', 'Find tasks and check progress in your workspace.', 'mcp.clickup.com/mcp', 'read'),
  hosted('Context7', 'Upstash', 'Development', 'Look up current library documentation and examples.', 'mcp.context7.com/mcp'),
  hosted('Wix', 'Wix', 'Design', 'Work with websites and content in your Wix account.', 'mcp.wix.com/mcp', 'wix:account'),
  hosted('Intercom', 'Intercom', 'Collaboration', 'Work with customer conversations and support context.', 'mcp.intercom.com/mcp', 'mcp'),
  hosted('Amplitude', 'Amplitude', 'Data', 'Read product analytics and investigate usage trends.', 'mcp.amplitude.com/mcp', 'all:read'),
  hosted('Grep', 'Vercel', 'Search', 'Find real code patterns across public GitHub projects.', 'mcp.grep.app'),
  hosted('Neon', 'Neon', 'Data', 'Inspect Postgres projects and database branches.', 'mcp.neon.tech/mcp', 'read'),
  hosted('Netlify', 'Netlify', 'Services', 'Review site configuration and recent deploys.', 'mcp.netlify.com/mcp', 'read'),
  hosted('Microsoft Learn', 'Microsoft', 'Development', 'Search Microsoft documentation and code samples.', 'learn.microsoft.com/api/mcp'),
  hosted('Sentry', 'Sentry', 'Services', 'Look up organizations for error monitoring.', 'mcp.sentry.dev/mcp', 'org:read'),
  hosted('Retool', 'Retool', 'Development', 'Explore internal apps and workspace resources.', 'mcp.retool.com/mcp', 'mcp:read'),
  hosted('Cloudflare Docs', 'Cloudflare', 'Development', 'Find guides for Workers, DNS and edge services.', 'docs.mcp.cloudflare.com/mcp'),
  hosted('AWS Knowledge', 'Amazon Web Services', 'Development', 'Check AWS service documentation and best practices.', 'knowledge-mcp.global.api.aws'),
  hosted('OpenAI Docs', 'OpenAI', 'Development', 'Find API reference material and integration guides.', 'developers.openai.com/mcp'),
  hosted('Sanity', 'Sanity', 'Design', 'Work with structured content and publishing projects.', 'mcp.sanity.io/mcp', 'global'),
  hosted('Cloudflare', 'Cloudflare', 'Services', 'Inspect account information for cloud infrastructure.', 'mcp.cloudflare.com/mcp', 'account:read')
];

/** Only simple destinations that can be reviewed without revealing inline credentials. */
export function safeDestination(d: McpServerDef) {
  if (Object.keys(d.env ?? {}).length || Object.keys(d.headers ?? {}).length || d.args?.length) return;
  if (d.transport === 'stdio') return /^[\w.-]+$/.test(d.command ?? '') ? d.command : undefined;
  if (/^https:\/\/[\w.-]+(?::\d+)?(?:\/(?:v\d+\/)?(?:mcp|sse)?)?$/.test(d.url ?? '')) return d.url;
  return undefined;
}

export function providerPreview(d: McpServerDef): McpServerDef {
  const { id, transport, disabled, harnesses } = d;
  const target = safeDestination(d);
  return { id, transport, disabled, harnesses, ...(transport === 'stdio' ? { command: target } : { url: target }) };
}

export function definition(c: Connector): McpServerDef {
  return { id: c.id, transport: 'http', url: c.url, description: c.description };
}

export function recipeFor(def: McpServerDef): Connector | undefined {
  if (def.transport !== 'http' || Object.keys(def.headers ?? {}).length) return;
  return connectors.find(c => c.id === def.id && c.url === def.url);
}
