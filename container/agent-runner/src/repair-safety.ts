/**
 * Options for a delivery-repair turn, which may only reformat a reply the
 * delivery gate rejected. `allowedTools: []` does not enforce that on its
 * own: it only lists the tools to approve without asking, and under
 * `bypassPermissions` every other built-in tool still runs. These options
 * remove the tools themselves: `tools: []` disables every built-in tool, the
 * tools that write, run commands or reach outside are also disallowed by
 * name, permission bypass is off, and no settings or MCP servers load.
 *
 * Spread these last into the query options so they win over the normal
 * values. The host mounts every repo, group and store path read-only for
 * these turns as well (src/container-runner.ts).
 */
export const REPAIR_DISALLOWED_TOOLS = [
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Task',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Skill',
  'SendMessage',
  'TeamCreate',
  'TeamDelete',
];

export function deliveryRepairOptions(isDeliveryRepair: boolean) {
  if (!isDeliveryRepair) return {};
  return {
    tools: [] as string[],
    allowedTools: [] as string[],
    disallowedTools: [...REPAIR_DISALLOWED_TOOLS],
    permissionMode: 'default' as const,
    allowDangerouslySkipPermissions: false,
    settingSources: [],
    mcpServers: {},
    strictMcpConfig: true,
  };
}
