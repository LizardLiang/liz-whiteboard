// src/routes/issues/$boardId_.$number.tsx
// The issue detail route, /issues/$boardId/$number. The trailing underscore on
// `$boardId_` keeps this route out of the board route's Outlet, so the detail
// page replaces the board page instead of rendering inside it.
//
// The page reads the same query as the board page (['issue-board', boardId]):
// the sub-issue list, prev/next and the link pickers need the board's issues,
// and every write already invalidates that key.

import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getIssueBoardPage } from '@/lib/issue-board/server-functions'
import { useIssueBoardSync } from '@/hooks/use-issue-board-sync'
import { IssueDetailView } from '@/components/issues/IssueDetailView'
import { classifyQueryFailure, isUnauthorizedError } from '@/lib/auth/errors'

export const Route = createFileRoute('/issues/$boardId_/$number')({
  component: IssueDetailPage,
})

function CenteredMessage({
  title,
  detail,
}: {
  title: string
  detail?: string
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-background">
      <p className="text-lg font-semibold">{title}</p>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      <Link
        to="/"
        className="text-sm text-primary underline underline-offset-4"
      >
        Back to dashboard
      </Link>
    </div>
  )
}

function IssueDetailPage() {
  const { boardId, number } = Route.useParams()
  const issueNumber = /^[1-9]\d*$/.test(number) ? Number(number) : Number.NaN

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['issue-board', boardId],
    queryFn: () => getIssueBoardPage({ data: boardId }),
    enabled: Number.isInteger(issueNumber) && issueNumber >= 1,
  })
  useIssueBoardSync(boardId)

  if (!Number.isInteger(issueNumber) || issueNumber < 1) {
    return <CenteredMessage title="Issue not found" />
  }
  if (isLoading) {
    return <CenteredMessage title="Loading issue..." />
  }
  if (isError) {
    return classifyQueryFailure({ error }) === 'forbidden' ? (
      <CenteredMessage title="You do not have access to this issue" />
    ) : (
      <CenteredMessage title="Failed to load issue" />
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
  const issue = data?.issues.find((i) => i.number === issueNumber)
  if (!data || !issue) {
    return <CenteredMessage title="Issue not found" />
  }

  return <IssueDetailView key={issue.id} data={data} issue={issue} />
}
