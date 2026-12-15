// src/routes/issues/$boardId.tsx
// The issue board route: one issue board per URL, like /canvas/$boardId.
//
// The route loads the board and owns the access states; the grouped list and kanban
// views live in IssueBoardView. Authorisation is the existing project-role machinery: the
// server refuses the read below VIEWER (`getIssueBoardPage`), and the role it
// returns only gates write affordances here — every mutation re-checks the
// role server side.

import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getIssueBoardPage } from '@/lib/issue-board/server-functions'
import { useIssueBoardSync } from '@/hooks/use-issue-board-sync'
import { IssueBoardView } from '@/components/issues/IssueBoardView'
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
  useIssueBoardSync(boardId)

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

  return <IssueBoardView key={boardId} data={data} />
}
