// e2e/count-issues.ts
// Prints how many issues carry the exact title in ISSUE_TITLE, read from the e2e
// database (E2E_DB_PATH). Run under BUN (needs bun:sqlite):
//   ISSUE_TITLE='Back mid-upload' bun run e2e/count-issues.ts
// Specs read the database through this when a page could show stale data.
import { Database } from 'bun:sqlite'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

const db = new Database(DB_PATH, { readonly: true })
const row = db
  .query('SELECT COUNT(*) AS n FROM "Issue" WHERE title = ?')
  .get(process.env.ISSUE_TITLE ?? '') as { n: number }
// Not console.log: it colours a number when FORCE_COLOR is set (Playwright sets it).
process.stdout.write(`${row.n}\n`)
