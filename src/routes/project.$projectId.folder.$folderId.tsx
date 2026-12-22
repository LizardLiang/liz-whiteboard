// src/routes/project.$projectId.folder.$folderId.tsx
// Folder view page — shows folders and whiteboards within a specific folder.

import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { FolderPlus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ProjectContentGrid } from '@/components/project/ProjectContentGrid'
import { ProjectPageSkeleton } from '@/components/project/ProjectPageSkeleton'
import { ProjectPageError } from '@/components/project/ProjectPageError'
import { ProjectAccessDenied } from '@/components/project/ProjectAccessDenied'
import { EmptyState } from '@/components/project/EmptyState'
import { Breadcrumb } from '@/components/project/Breadcrumb'
import { CreateWhiteboardDialog } from '@/components/navigator/CreateWhiteboardDialog'
import { CreateCanvasBoardDialog } from '@/components/navigator/CreateCanvasBoardDialog'
import { CreateIssueBoardDialog } from '@/components/navigator/CreateIssueBoardDialog'
import { CreateFolderDialog } from '@/components/navigator/CreateFolderDialog'
import { CreateBoardMenu } from '@/components/navigator/CreateBoardMenu'
import { getProjectPageContent } from '@/routes/api/projects'
import { isForbiddenError, isUnauthorizedError } from '@/lib/auth/errors'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { useT } from '@/lib/i18n/use-t'
import { tError } from '@/lib/i18n/t-error'

export const Route = createFileRoute('/project/$projectId/folder/$folderId')({
  component: FolderPage,
})

export function FolderPage() {
  const t = useT()
  const { projectId, folderId } = Route.useParams()
  const [whiteboardDialogOpen, setWhiteboardDialogOpen] = useState(false)
  const [canvasBoardDialogOpen, setCanvasBoardDialogOpen] = useState(false)
  const [issueBoardDialogOpen, setIssueBoardDialogOpen] = useState(false)
  const [folderDialogOpen, setFolderDialogOpen] = useState(false)

  const {
    data: content,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['project-page', projectId, folderId],
    queryFn: () => getProjectPageContent({ data: { projectId, folderId } }),
  })

  if (isLoading) {
    return (
      <div className="container mx-auto px-4 py-8">
        <div className="h-4 w-64 bg-muted animate-pulse rounded mb-4" />
        <div className="h-8 w-48 bg-muted animate-pulse rounded mb-6" />
        <ProjectPageSkeleton />
      </div>
    )
  }

  if (isError || !content) {
    return (
      <div className="container mx-auto px-4 py-8">
        <ProjectPageError
          message={
            error instanceof Error
              ? tError(t, error)
              : t('project.page.loadFolderFailed')
          }
          onRetry={() => refetch()}
        />
      </div>
    )
  }

  // getProjectPageContent resolves (does not throw) a FORBIDDEN payload when
  // the viewer lacks VIEWER+ role — guard before touching content.folders.
  if (isForbiddenError(content)) {
    return (
      <div className="container mx-auto px-4 py-8">
        <ProjectAccessDenied message={content.message} />
      </div>
    )
  }

  // Session expired between page load and this fetch — root-provider's
  // global onSuccess handler already surfaces the session-expired modal;
  // this is just the render-side guard so we don't touch content.folders.
  if (isUnauthorizedError(content)) {
    return (
      <div className="container mx-auto px-4 py-8">
        <ProjectPageSkeleton />
      </div>
    )
  }

  const folderName =
    content.currentFolder?.name ?? t('project.page.folderFallback')
  const isEmpty =
    content.folders.length === 0 &&
    content.whiteboards.length === 0 &&
    content.canvasBoards.length === 0 &&
    content.issueBoards.length === 0

  return (
    <div className="min-h-screen bg-background">
      {/* Page header */}
      <div className="border-b">
        <div className="container mx-auto px-4 py-6">
          <Breadcrumb items={content.breadcrumb} projectId={projectId} />
          <div className="flex items-center justify-between">
            <h1 className="text-3xl font-bold">{folderName}</h1>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                onClick={() => setFolderDialogOpen(true)}
              >
                <FolderPlus className="mr-2 h-4 w-4" />
                {t('navigator.newFolder')}
              </Button>
              <CreateBoardMenu
                onCreateWhiteboard={() => setWhiteboardDialogOpen(true)}
                onCreateCanvasBoard={() => setCanvasBoardDialogOpen(true)}
                onCreateIssueBoard={() => setIssueBoardDialogOpen(true)}
              >
                <Button>
                  <Plus className="mr-2 h-4 w-4" />
                  {t('navigator.newBoard')}
                </Button>
              </CreateBoardMenu>
            </div>
          </div>
        </div>
      </div>

      {/* Main content */}
      <div className="container mx-auto px-4 py-8">
        {isEmpty ? (
          <EmptyState
            onCreateWhiteboard={() => setWhiteboardDialogOpen(true)}
            onCreateCanvasBoard={() => setCanvasBoardDialogOpen(true)}
            onCreateIssueBoard={() => setIssueBoardDialogOpen(true)}
          />
        ) : (
          <ProjectContentGrid
            projectId={projectId}
            folders={content.folders}
            whiteboards={content.whiteboards}
            canvasBoards={content.canvasBoards}
            issueBoards={content.issueBoards}
            canDelete={hasMinimumRole(content.viewerRole, 'EDITOR')}
          />
        )}
      </div>

      {/* Dialogs */}
      <CreateWhiteboardDialog
        open={whiteboardDialogOpen}
        onOpenChange={setWhiteboardDialogOpen}
        projectId={projectId}
        folderId={folderId}
      />
      <CreateCanvasBoardDialog
        open={canvasBoardDialogOpen}
        onOpenChange={setCanvasBoardDialogOpen}
        projectId={projectId}
        folderId={folderId}
      />
      <CreateIssueBoardDialog
        open={issueBoardDialogOpen}
        onOpenChange={setIssueBoardDialogOpen}
        projectId={projectId}
        folderId={folderId}
      />
      <CreateFolderDialog
        open={folderDialogOpen}
        onOpenChange={setFolderDialogOpen}
        projectId={projectId}
        parentFolderId={folderId}
      />
    </div>
  )
}
