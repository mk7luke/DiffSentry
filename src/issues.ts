import { Octokit } from "@octokit/rest";
import { logger } from "./logger.js";
import { en, type Translator } from "./i18n.js";

export interface LinkedIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  url: string;
}

/**
 * Parse PR description/body for issue references.
 * Supports: fixes #123, closes #123, resolves #123 (and singular forms)
 * Also: linked to #123, references #123, relates to #123, re #123
 * Also: bare #123 references
 * Ignores references inside code blocks.
 */
export function parseIssueReferences(description: string): number[] {
  if (!description) return [];

  // Strip fenced code blocks (``` ... ```)
  const withoutCodeBlocks = description.replace(/```[\s\S]*?```/g, "");
  // Strip inline code (`...`)
  const cleaned = withoutCodeBlocks.replace(/`[^`]*`/g, "");

  const issueNumbers = new Set<number>();

  // Match all #\d+ patterns
  const matches = cleaned.matchAll(/#(\d+)/g);
  for (const match of matches) {
    const num = parseInt(match[1], 10);
    if (num > 0) {
      issueNumbers.add(num);
    }
  }

  return Array.from(issueNumbers).sort((a, b) => a - b);
}

/**
 * Fetch full issue details from GitHub.
 * Silently skips issues that return 404 (not found or in a different repo).
 */
export async function fetchLinkedIssues(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumbers: number[]
): Promise<LinkedIssue[]> {
  const issues: LinkedIssue[] = [];

  for (const num of issueNumbers) {
    try {
      const { data } = await octokit.issues.get({
        owner,
        repo,
        issue_number: num,
      });

      issues.push({
        number: data.number,
        title: data.title,
        body: data.body ?? "",
        state: data.state,
        labels: data.labels.map((l) =>
          typeof l === "string" ? l : l.name ?? ""
        ),
        url: data.html_url,
      });
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status === 404) {
        logger.debug(`Issue #${num} not found, skipping`);
      } else {
        logger.warn({ err }, `Failed to fetch issue #${num}`);
      }
    }
  }

  return issues;
}

/**
 * Format issues as a CodeRabbit-style bullet list intended to be appended
 * inside the walkthrough collapse (sibling to "Possibly related PRs").
 */
export function formatIssuesForWalkthrough(issues: LinkedIssue[], t: Translator = en): string {
  if (issues.length === 0) return "";

  const bullets = issues
    .map((i) => {
      const dot = i.state === "open" ? "🟢" : "🔴";
      return `- [#${i.number}](${i.url}) — ${i.title} ${dot}`;
    })
    .join("\n");

  return t("linkedIssues", { bullets });
}
