// Hermes-inspired on-demand tool group loader.
// Keeps the model's active tool schema set lean (15-22 tools instead of 40-70+) so open-weight
// and reasoning models stay focused and cut per-turn prompt tokens by 50-70%, while any
// specialized group (browser, desktop, vault, schedule, skills, focus, mcp) unlocks in 1 call.
import { z } from 'zod';

export const TOOL_GROUPS = {
  browser: {
    description: 'Nova Browser visual web automation (open, snapshot, click, type, batch, eval, drag, tabs)',
    tools: ['browser_open', 'browser_snapshot', 'browser_click', 'browser_hover', 'browser_select', 'browser_drag', 'browser_type', 'browser_scroll', 'browser_key', 'browser_nav', 'browser_wait', 'browser_batch', 'browser_eval', 'browser_tabs', 'browser_handoff', 'browser_close'],
    match: /\b(browser|website|webpage|web page|lichess|chess|gmail|youtube|login|sign in|url|https?:\/\/|click|fill form|html\b|render|visual check|verify.*page|check.*game|play.*online)\b/i,
  },
  desktop: {
    description: 'Nova Virtual Desktop isolated display (desktop_open, desktop_run, desktop_screenshot, click/type)',
    tools: ['desktop_open', 'desktop_run', 'desktop_screenshot', 'desktop_click', 'desktop_type', 'desktop_act', 'desktop_close'],
    match: /\b(virtual desktop|xvfb|desktop_open|desktop_run|gui app|display|isolated desktop)\b/i,
  },
  vault: {
    description: 'Encrypted multi-account Credential Vault (vault_lookup, vault_save, vault_fill, vault_delete)',
    tools: ['vault_lookup', 'vault_save', 'vault_fill', 'vault_delete'],
    match: /\b(vault|password|credential|passphrase|login|account|sign in|autofill)\b/i,
  },
  schedule: {
    description: 'Scheduled recurring jobs & automations (schedule_job, update_job, list_jobs)',
    tools: ['schedule_job', 'update_job', 'list_jobs'],
    match: /\b(schedule|cron|every day|every morning|every week|recurring|automate|job|daily|weekly)\b/i,
  },
  skills: {
    description: 'Reusable procedural skills (use_skill, install_skill, save_skill, forget_skill)',
    tools: ['use_skill', 'install_skill', 'save_skill', 'forget_skill'],
    match: /\b(skill|skills|workflow|playbook|how-to)\b/i,
  },
  focus: {
    description: 'Focus mode timer & distraction guard (start_focus, stop_focus)',
    tools: ['start_focus', 'stop_focus'],
    match: /\b(focus mode|pomodoro|stay focused|distract|deep work)\b/i,
  },
  mcp: {
    description: 'External MCP server connections (add_connection, login_connection, remove_connection, connection_tools, use_connection)',
    tools: ['add_connection', 'login_connection', 'remove_connection', 'connection_tools', 'use_connection'],
    match: /\b(mcp|connection|composio|notion|github mcp|linear|slack|calendar|oauth|server)\b/i,
  },
};

const GROUP_BY_TOOL = new Map();
for (const [group, cfg] of Object.entries(TOOL_GROUPS)) {
  for (const name of cfg.tools) GROUP_BY_TOOL.set(name, group);
}

export function groupForTool(toolName) {
  return GROUP_BY_TOOL.get(toolName) ?? null;
}

export function detectGroupsForText(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const hits = [];
  for (const [group, cfg] of Object.entries(TOOL_GROUPS)) {
    if (cfg.match.test(s)) hits.push(group);
  }
  return hits;
}

/**
 * Manages a lean active subset of `allTools` plus an `enable_tools` tool that dynamically
 * unlocks deferred groups on demand and notifies `onChange(nextActiveTools)`.
 */
export function createToolManager({ allTools, deferredGroups = [], initialUnlocked = [], onChange = null } = {}) {
  const deferredSet = new Set(deferredGroups);
  const unlocked = new Set(initialUnlocked);

  // Only list deferred groups that actually have at least one tool present in `allTools`.
  const presentDeferredGroups = () => [...deferredSet].filter((g) => {
    const cfg = TOOL_GROUPS[g];
    return cfg && !unlocked.has(g) && allTools.some((t) => cfg.tools.includes(t.name));
  });

  const isToolActive = (tool) => {
    const g = GROUP_BY_TOOL.get(tool.name);
    if (!g) return true; // Core / ungrouped tool: always active
    if (!deferredSet.has(g)) return true; // Group not deferred: always active
    return unlocked.has(g);
  };

  let enableTool = null;

  const activeTools = () => {
    const list = allTools.filter(isToolActive);
    const remaining = presentDeferredGroups();
    if (remaining.length) {
      const desc = remaining.map((g) => `"${g}" (${TOOL_GROUPS[g].description})`).join('; ');
      enableTool = {
        name: 'enable_tools',
        description: `Unlock additional specialized tool groups on demand before using them. Currently available to unlock: ${desc}.`,
        parameters: z.object({
          groups: z.array(z.string().min(1)).min(1).max(8).describe('Group names to unlock, e.g. ["browser"] or ["desktop", "vault"].'),
        }),
        executionMode: 'sequential',
        execute: async ({ groups }) => {
          const added = [];
          const unknown = [];
          for (const raw of groups) {
            const g = String(raw).trim().toLowerCase();
            if (!TOOL_GROUPS[g]) { unknown.push(raw); continue; }
            if (!unlocked.has(g)) { unlocked.add(g); added.push(g); }
          }
          const next = activeTools();
          onChange?.(next);
          const unlockedNames = added.flatMap((g) => TOOL_GROUPS[g].tools.filter((n) => allTools.some((t) => t.name === n)));
          const parts = [];
          if (added.length) parts.push(`Unlocked ${added.join(', ')}: ${unlockedNames.join(', ')}. You can call them now.`);
          else parts.push('Those tool groups are already unlocked.');
          if (unknown.length) parts.push(`Unknown group(s): ${unknown.join(', ')}. Valid: ${Object.keys(TOOL_GROUPS).join(', ')}.`);
          return parts.join(' ');
        },
      };
      list.push(enableTool);
    }
    return list;
  };

  return {
    activeTools,
    unlock(groups = []) {
      let changed = false;
      for (const g of groups) {
        if (deferredSet.has(g) && !unlocked.has(g)) { unlocked.add(g); changed = true; }
      }
      if (changed) onChange?.(activeTools());
      return changed;
    },
    autoUnlockForText(text) {
      return this.unlock(detectGroupsForText(text));
    },
    hintFor(toolName) {
      const g = GROUP_BY_TOOL.get(toolName);
      if (g && deferredSet.has(g) && !unlocked.has(g) && allTools.some((t) => t.name === toolName)) return g;
      return null;
    },
    unlockedGroups: () => [...unlocked],
    pendingGroups: presentDeferredGroups,
  };
}
