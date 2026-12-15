// src/data/folder-placement.ts
// Shared placement check for board kinds filed under a project folder.

import { db } from '@/db'

/** A folder id that is not in the project reads exactly like a missing folder. */
export class FolderNotFoundError extends Error {
  constructor() {
    super('Folder not found')
    this.name = 'FolderNotFoundError'
  }
}

/** Throw FolderNotFoundError unless the folder (when given) belongs to the project. */
export function assertFolderInProject(
  folderId: string | null | undefined,
  projectId: string,
): void {
  if (folderId === null || folderId === undefined) return
  const folder = db
    .prepare('SELECT "projectId" FROM "Folder" WHERE "id" = ?')
    .get(folderId) as { projectId: string } | undefined
  if (!folder || folder.projectId !== projectId) {
    throw new FolderNotFoundError()
  }
}
