// src/routes/issues/$boardId_.$issueId.tsx
// The issue detail route, /issues/$boardId/$issueId (the issue uuid). The trailing underscore on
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
import { useT } from '@/lib/i18n/use-t'
import { PhoneNavigatorButton } from '@/components/layout/BoardChip'

export const Route = createFileRoute('/issues/$boardId_/$issueId')({
  component: IssueDetailPage,
})

function CenteredMessage({
  title,
  detail,
}: {
  title: string
  detail?: string
}) {
  const t = useT()
  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-3 bg-background">
      <PhoneNavigatorButton className="absolute left-3 top-3" />
      <p className="text-lg font-semibold">{title}</p>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      <Link
        to="/"
        className="text-sm text-primary underline underline-offset-4"
      >
        {t('common.backToDashboard')}
      </Link>
    </div>
  )
}

function IssueDetailPage() {
  const { boardId, issueId } = Route.useParams()
  const t = useT()

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['issue-board', boardId],
    queryFn: () => getIssueBoardPage({ data: boardId }),
  })
  useIssueBoardSync(boardId)

  if (isLoading) {
    return <CenteredMessage title={t('issues.route.loadingIssue')} />
  }
  if (isError) {
    return classifyQueryFailure({ error }) === 'forbidden' ? (
      <CenteredMessage title={t('issues.route.issueForbidden')} />
    ) : (
      <CenteredMessage title={t('issues.route.issueFailed')} />
    )
  }
  if (isUnauthorizedError(data)) {
    return (
      <CenteredMessage
        title={t('issues.route.sessionExpired')}
        detail={t('issues.route.signInAgain')}
      />
    )
  }
  const issue = data?.issues.find((i) => i.id === issueId)
  if (!data || !issue) {
    return <CenteredMessage title={t('issues.route.issueNotFound')} />
  }

  return <IssueDetailView key={issue.id} data={data} issue={issue} />
}
