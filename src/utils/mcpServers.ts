export interface McpServerConfig {
  url: string;
  bearer_token?: string;
  token_server_url?: string;
  api_token?: string;
}

export function upsertMcpServer(
  servers: Readonly<Record<string, McpServerConfig>>,
  serverName: string,
  config: McpServerConfig,
  editingServerName: string | null,
): Record<string, McpServerConfig> {
  const next = { ...servers };

  if (editingServerName && editingServerName !== serverName) {
    delete next[editingServerName];
  }

  next[serverName] = config;
  return next;
}
