// src/routes/issues/$boardId.tsx
// The issue board route: one issue board per URL, like /canvas/$boardId.
//
// Phase 2 ships the page shell (load, access states, header, state sections
// with counts). The grouped list and kanban views replace the section summary
// in later phases. Authorisation is the existing project-role machinery: the
// server refuses the read below VIEWER (`getIssueBoardPage`), and the role it
// returns only gates write affordances here — every mutation re-checks the
// role server side.

import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getIssueBoardPage } from '@/lib/issue-board/server-functions'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { classifyQueryFailure, isUnauthorizedError } from '@/lib/auth/errors'

export const Route = createFileRoute('/issues/$boardId')({
  component: IssueBoardPage,
})

function CenteredMessage({
  title,
  detail,
  withHomeLink = false,
}: {
  title: string
  detail?: string
  withHomeLink?: boolean
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-background">
      <p className="text-lg font-semibold">{title}</p>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      {withHomeLink && (
        <Link
          to="/"
          className="text-sm text-primary underline underline-offset-4"
        >
          Back to dashboard
        </Link>
      )}
    </div>
  )
}

function IssueBoardPage() {
  const { boardId } = Route.useParams()

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['issue-board', boardId],
    queryFn: () => getIssueBoardPage({ data: boardId }),
  })

  if (isLoading) {
    return <CenteredMessage title="Loading board..." />
  }

  if (isError) {
    if (classifyQueryFailure({ error }) === 'forbidden') {
      return (
        <CenteredMessage
          title="You do not have access to this board"
          detail="Ask a project admin for access, then reload."
          withHomeLink
        />
      )
    }
    return (
      <CenteredMessage
        title="Failed to load board"
        detail="Something went wrong loading this issue board. Please try again."
        withHomeLink
      />
    )
  }

  if (isUnauthorizedError(data)) {
    return (
      <CenteredMessage
        title="Your session expired"
        detail="Please sign in again."
      />
    )
  }

  if (!data) {
    return (
      <CenteredMessage
        title="Board not found"
        detail="This issue board does not exist or you don't have access to it."
        withHomeLink
      />
    )
  }

  const canEdit = hasMinimumRole(data.viewerRole, 'EDITOR')
  const countByState = new Map<string, number>()
  for (const issue of data.issues) {
    countByState.set(issue.state.id, (countByState.get(issue.state.id) ?? 0) + 1)
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center justify-between border-b px-4 py-2">
        <h1 className="text-xl font-semibold">{data.board.name}</h1>
        {!canEdit && (
          <span className="rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground">
            Read-only
          </span>
        )}
      </div>
      <div className="flex-1 overflow-auto p-4">
        <ul className="space-y-2" aria-label="Issue states">
          {data.states.map((state) => (
            <li
              key={state.id}
              className="flex items-center gap-2 text-sm"
              data-testid="issue-state-section"
            >
              <span
                className="h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: state.color }}
              />
              <span className="font-medium">{state.label}</span>
              <span className="text-muted-foreground">
                {countByState.get(state.id) ?? 0}
              </span>
            </li>
          ))}
        </ul>
        {data.issues.length === 0 && (
          <p className="mt-6 text-sm text-muted-foreground">
            No issues yet
          </p>
        )}
      </div>
    </div>
  )
}