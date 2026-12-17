import { describe, expect, it } from "bun:test";
import { upsertMcpServer } from "../src/utils/mcpServers";

describe("MCP server persistence state", () => {
  it("returns the complete server map before persistence", () => {
    const existing = {
      docs: { url: "https://example.com/docs/mcp" },
    };

    const next = upsertMcpServer(
      existing,
      "crm",
      {
        url: "https://example.com/crm/mcp",
        bearer_token: "secret",
      },
      null,
    );

    expect(next).toEqual({
      docs: { url: "https://example.com/docs/mcp" },
      crm: {
        url: "https://example.com/crm/mcp",
        bearer_token: "secret",
      },
    });
    expect(existing).toEqual({
      docs: { url: "https://example.com/docs/mcp" },
    });
  });

  it("removes the previous key when a server is renamed", () => {
    const next = upsertMcpServer(
      {
        oldName: { url: "https://example.com/old/mcp" },
        docs: { url: "https://example.com/docs/mcp" },
      },
      "newName",
      { url: "https://example.com/new/mcp" },
      "oldName",
    );

    expect(next).toEqual({
      newName: { url: "https://example.com/new/mcp" },
      docs: { url: "https://example.com/docs/mcp" },
    });
  });

  it("computes the server map before passing it to persistence", async () => {
    const settingsSource = await Bun.file(
      "src/components/settings/SettingsView.tsx",
    ).text();
    const buildIndex = settingsSource.indexOf(
      "const nextServers = upsertMcpServer(",
    );
    const persistIndex = settingsSource.indexOf(
      "await persistMcpServers(nextServers)",
      buildIndex,
    );

    expect(buildIndex).toBeGreaterThan(-1);
    expect(persistIndex).toBeGreaterThan(buildIndex);
    expect(settingsSource).not.toContain(
      "let nextServers: Record<string, McpServerConfig> = {}",
    );
  });
});
