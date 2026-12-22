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
import { useT } from '@/lib/i18n/use-t'
import { PhoneNavigatorButton } from '@/components/layout/BoardChip'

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
  const t = useT()
  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-3 bg-background">
      <PhoneNavigatorButton className="absolute left-3 top-3" />
      <p className="text-lg font-semibold">{title}</p>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
      {withHomeLink && (
        <Link
          to="/"
          className="text-sm text-primary underline underline-offset-4"
        >
          {t('common.backToDashboard')}
        </Link>
      )}
    </div>
  )
}

function IssueBoardPage() {
  const { boardId } = Route.useParams()
  const t = useT()

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['issue-board', boardId],
    queryFn: () => getIssueBoardPage({ data: boardId }),
  })
  useIssueBoardSync(boardId)

  if (isLoading) {
    return <CenteredMessage title={t('issues.route.loadingBoard')} />
  }

  if (isError) {
    if (classifyQueryFailure({ error }) === 'forbidden') {
      return (
        <CenteredMessage
          title={t('issues.route.boardForbidden')}
          detail={t('issues.route.boardForbiddenDetail')}
          withHomeLink
        />
      )
    }
    return (
      <CenteredMessage
        title={t('issues.route.boardFailed')}
        detail={t('issues.route.boardFailedDetail')}
        withHomeLink
      />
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

  if (!data) {
    return (
      <CenteredMessage
        title={t('issues.route.boardNotFound')}
        detail={t('issues.route.boardNotFoundDetail')}
        withHomeLink
      />
    )
  }

  return <IssueBoardView key={boardId} data={data} />
}
