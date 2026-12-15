// src/lib/issue-board/clipboard.ts
// Pure formatters behind "Copy SIP-01" and "Copy agent prompt". No DOM, no
// clipboard call: callers own writing the result.

export interface ClipboardIssue {
  id: string
  /** The code users see, e.g. SIP-01. */
  code: string
  title: string
  notes: string | null
}

export interface ClipboardParent {
  code: string
  title: string
}

export interface ClipboardChild {
  code: string
  title: string
  stateLabel: string
  isCompleted: boolean
}

/** Any run of line breaks, and the whitespace around it, becomes one space. */
export function collapseLineBreaks(value: string): string {
  return value.replace(/\s*(?:\r\n|\r|\n)\s*/g, ' ')
}

/** An odd count of line-leading fences means one never closes. */
function hasUnbalancedFence(text: string): boolean {
  const fenceLines = text
    .split(/\r\n|\r|\n/)
    .filter((line) => /^ {0,3}```/.test(line))
  return fenceLines.length % 2 !== 0
}

/**
 * Markdown for "Copy agent prompt": title, notes trimmed (omitted when
 * empty), the parent and direct sub-issues (omitted when none), and a hint
 * on how to read the issue again through the issue MCP tools.
 */
export function formatIssueAgentPrompt(
  issue: ClipboardIssue,
  boardId: string,
  parent: ClipboardParent | null,
  children: ReadonlyArray<ClipboardChild>,
): string {
  const sections: Array<string> = [`# ${collapseLineBreaks(issue.title)}`]

  const notes = issue.notes?.trim() ?? ''
  if (notes.length > 0) {
    // An open fence would swallow every later section into one code block.
    sections.push(hasUnbalancedFence(notes) ? `${notes}\n\`\`\`` : notes)
  }

  if (parent !== null) {
    sections.push(`## Parent\n${parent.code} ${parent.title}`)
  }

  if (children.length > 0) {
    const rows = children
      .map(
        (c) =>
          `- [${c.isCompleted ? 'x' : ' '}] ${c.code} ${c.title} (${c.stateLabel})`,
      )
      .join('\n')
    sections.push(`## Sub-issues\n${rows}`)
  }

  sections.push(
    [
      '---',
      `This task is issue ${issue.code} (${issue.id}) on issue board \`${boardId}\`. Re-read it with the issue tools:`,
      `\`issue_list\` with \`boardId: ${boardId}\` and \`issueId: ${issue.id}\`.`,
      'Mark it done with `issue_complete`, or update it with `issue_update`.',
    ].join('\n'),
  )

  return sections.join('\n\n')
}
