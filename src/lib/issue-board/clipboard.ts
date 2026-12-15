// src/lib/issue-board/clipboard.ts
// Pure formatters behind "Copy #N" and "Copy agent prompt". No DOM, no
// clipboard call: callers own writing the result.

export interface ClipboardIssue {
  number: number
  title: string
  notes: string | null
}

export interface ClipboardParent {
  number: number
  title: string
}

export interface ClipboardChild {
  number: number
  title: string
  stateLabel: string
  isCompleted: boolean
}

/** `#<number>`, exactly what "Copy #N" puts on the clipboard. */
export function formatIssueId(number: number): string {
  return `#${number}`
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
 * Markdown for "Copy agent prompt": title, notes verbatim (omitted when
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
    sections.push(`## Parent\n${formatIssueId(parent.number)} ${parent.title}`)
  }

  if (children.length > 0) {
    const rows = children
      .map(
        (c) =>
          `- [${c.isCompleted ? 'x' : ' '}] ${formatIssueId(c.number)} ${c.title} (${c.stateLabel})`,
      )
      .join('\n')
    sections.push(`## Sub-issues\n${rows}`)
  }

  sections.push(
    [
      '---',
      `This task is issue ${formatIssueId(issue.number)} on issue board \`${boardId}\`. Re-read it with the issue tools:`,
      `\`issue_list\` with \`boardId: ${boardId}\` and \`number: ${issue.number}\`.`,
      'Mark it done with `issue_complete`, or update it with `issue_update`.',
    ].join('\n'),
  )

  return sections.join('\n\n')
}
