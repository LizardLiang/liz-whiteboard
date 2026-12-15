// src/routes/issues/$boardId_.$number.tsx
// The issue detail route, /issues/$boardId/$number. The trailing underscore on
// `$boardId_` keeps this route out of the board route's Outlet, so the detail
// page replaces the board page instead of rendering inside it.
//
// Phase 2 ships the shell (load, access states, #N and title). The autosaving
// editor and side rail arrive in a later phase.

import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getIssueByNumberFn } from '@/lib/issue-board/server-functions'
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
    queryKey: ['issue-detail', boardId, issueNumber],
    queryFn: () =>
      getIssueByNumberFn({ data: { boardId, number: issueNumber } }),
    enabled: Number.isInteger(issueNumber) && issueNumber >= 1,
  })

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
  if (!data) {
    return <CenteredMessage title="Issue not found" />
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center gap-3 border-b px-4 py-2">
        <Link
          to="/issues/$boardId"
          params={{ boardId }}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          Back to board
        </Link>
        <span className="text-sm text-muted-foreground">
          #{data.issue.number}
        </span>
        <h1 className="text-xl font-semibold">{data.issue.title}</h1>
      </div>
    </div>
  )
}