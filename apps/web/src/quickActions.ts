import type { CopilotMode } from "@nas-copilot-desk/core";

export interface QuickAction {
  id: string;
  title: string;
  detail: string;
  category: "work" | "review" | "context";
  mode: CopilotMode;
  prompt: string;
}

export const QUICK_ACTIONS: QuickAction[] = [
  {
    id: "continue",
    title: "Continue and finish",
    detail: "Resume from the current state, verify the result, and finish cleanly.",
    category: "work",
    mode: "goal",
    prompt: "Continue from the current state. Finish the task end to end, run the relevant verification, and report the result and any remaining risk.",
  },
  {
    id: "progress",
    title: "Progress brief",
    detail: "Get a compact handoff before you step in.",
    category: "context",
    mode: "ask",
    prompt: "Give me a concise progress brief: what is complete, what is running now, decisions needed from me, and the next three actions.",
  },
  {
    id: "tests",
    title: "Run relevant tests",
    detail: "Choose focused checks, fix failures, and summarize evidence.",
    category: "work",
    mode: "goal",
    prompt: "Run the tests and checks relevant to the current changes. Fix failures that are caused by this work, then summarize exactly what passed and what remains unverified.",
  },
  {
    id: "review",
    title: "Review current changes",
    detail: "Look for bugs, regressions, unsafe behavior, and missing tests.",
    category: "review",
    mode: "ask",
    prompt: "Review the current worktree changes. Lead with concrete bugs, regressions, security risks, and missing tests, ordered by severity with file references. If clean, say so and name residual risk.",
  },
  {
    id: "security",
    title: "Security review",
    detail: "Inspect trust boundaries, secrets, permissions, and injection paths.",
    category: "review",
    mode: "ask",
    prompt: "Perform a focused security review of the current changes, especially authentication, authorization, secret handling, command execution, path validation, and data exposure. Report actionable findings first.",
  },
  {
    id: "status",
    title: "Explain worktree state",
    detail: "Summarize branch, changed files, commits, and anything untracked.",
    category: "context",
    mode: "ask",
    prompt: "Inspect the Git worktree and explain the branch, changed and untracked files, recent commits, and whether the current state is ready to review or commit. Do not modify anything.",
  },
  {
    id: "delegate",
    title: "Delegate independent work",
    detail: "Split the request into parallel subagent tasks where isolation is useful.",
    category: "work",
    mode: "goal",
    prompt: "Break the current request into independent workstreams and delegate to specialized subagents where that will reduce elapsed time or improve review quality. Keep ownership boundaries clear, integrate the results, run verification, and finish the task end to end.",
  },
  {
    id: "research",
    title: "Research before coding",
    detail: "Gather primary evidence, state assumptions, then recommend a path.",
    category: "context",
    mode: "plan",
    prompt: "Research the uncertain parts of this task before changing code. Prefer primary documentation and the repository's own evidence, state assumptions explicitly, then propose the smallest well-supported implementation plan.",
  },
  {
    id: "simplify",
    title: "Simplify current changes",
    detail: "Remove accidental complexity without changing intended behavior.",
    category: "review",
    mode: "ask",
    prompt: "Review the current changes for accidental complexity, duplication, unnecessary abstractions, and confusing naming. Suggest the smallest simplifications that preserve intended behavior and existing project conventions.",
  },
];

export function filterQuickActions(query: string, actions = QUICK_ACTIONS): QuickAction[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return actions;
  return actions.filter((action) => `${action.title} ${action.detail} ${action.category}`.toLowerCase().includes(normalized));
}
