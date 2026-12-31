import { IssueChatCommand } from "./types.js";
import { en, type Translator } from "./i18n.js";
import { extractSlashCommand, SlashOptions } from "./slash-commands.js";
import { unrecognized } from "./commands.js";

/**
 * Parse a chat command from a comment posted on a GitHub issue (not a PR).
 * Returns null if the comment isn't addressed to us. The issue command
 * vocabulary is a subset of the PR commands — diff/review/full-review/
 * simplify/autofix/etc. don't apply because there is no diff.
 *
 * As on PRs, `@bot <anything>` falls through to a chat response grounded in
 * the issue context, while slash commands are strict.
 */
export function parseIssueCommand(
  body: string,
  botName: string,
  slashOpts: SlashOptions = {}
): IssueChatCommand | null {
  // Slash first, matching the PR parser. A bare PR-only command (`/review` on
  // an issue) is an exact vocabulary match, so it earns no suggestion and
  // stays silent rather than nagging.
  const slash = extractSlashCommand(body, botName, slashOpts);
  if (slash) {
    return matchIssueCommand(slash.text) ?? unrecognized(slash.syntax, slash.name);
  }

  const mentionPattern = new RegExp(`@${botName}\\b`, "i");
  const match = mentionPattern.exec(body);
  if (!match) return null;

  const afterMention = body.slice(match.index + match[0].length).trim();
  return matchIssueCommand(afterMention) ?? { type: "chat", message: afterMention };
}

/**
 * Match issue command text against the issue vocabulary. Null means no match;
 * the caller decides whether that is chat, an error, or silence.
 */
function matchIssueCommand(text: string): IssueChatCommand | null {
  const afterMention = text.trim();
  const lower = afterMention.toLowerCase();

  // learn / remember <text> — saved to the per-repo learnings store
  if (lower.startsWith("learn") || lower.startsWith("remember")) {
    const keyword = lower.startsWith("learn") ? "learn" : "remember";
    const content = afterMention.slice(keyword.length).trim();
    return { type: "learn", content };
  }

  // plan [optional focus] — generate an implementation plan
  if (lower.startsWith("plan")) {
    const target = afterMention.replace(/^plan/i, "").trim();
    return { type: "plan", target: target || undefined };
  }

  const single: Record<string, IssueChatCommand> = {
    help: { type: "help" },
    summary: { type: "summary" },
    summarize: { type: "summary" },
    pause: { type: "pause" },
    resume: { type: "resume" },
    configuration: { type: "configuration" },
    config: { type: "configuration" },
  };

  const firstWord = lower.split(/\s/)[0];
  if (firstWord in single) {
    return single[firstWord];
  }

  return null;
}

/**
 * Markdown help message for issues. Distinct from the PR help — only commands
 * that apply to issues are listed here so users don't get confused.
 */
export function formatIssueHelpMessage(botName: string, t: Translator = en): string {
  const rows: [string, string][] = [
    ["/summary", t("issueCommands.help.rows.summary")],
    ["/plan [focus]", t("issueCommands.help.rows.plan")],
    ["/pause", t("issueCommands.help.rows.pause")],
    ["/resume", t("issueCommands.help.rows.resume")],
    ["/configuration", t("issueCommands.help.rows.configuration")],
    ["/learn <text>", t("issueCommands.help.rows.learn")],
    ["/help", t("commands.help.rows.help")],
  ];
  return [
    t("issueCommands.help.title"),
    "",
    t("commands.help.intro", { botName }),
    "",
    t("commands.help.tableHeader"),
    ...rows.map(([command, description]) => `| \`${command}\` | ${description} |`),
    "",
    t("issueCommands.help.footer", { botName }),
  ].join("\n");
}
