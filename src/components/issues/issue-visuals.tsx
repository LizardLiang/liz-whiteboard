// src/components/issues/issue-visuals.tsx
// Small presentational pieces shared by the issue list rows: priority glyph,
// sub-issue progress ring, state dot, source mark and label chip.

import { Sparkles, User } from 'lucide-react'
import type {
  IssueLabelRecord,
  IssueSource,
  IssueStateRecord,
} from '@/data/models'
import { issuePriorityLabel } from '@/lib/issue-board/list-model'
import { cn } from '@/lib/utils'

/** Three ascending bars filled up to the level; Urgent is an exclamation mark. */
export function PriorityIcon({ priority }: { priority: number }) {
  const filled = (level: number) =>
    priority > 0 && priority <= level ? 1 : 0.28
  const label = issuePriorityLabel(priority)
  return (
    <span
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground"
      data-priority={priority}
      title={label}
      aria-label={label}
    >
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        {priority === 1 ? (
          <>
            <rect x="6.4" y="1.5" width="3.2" height="8.4" rx="1.4" />
            <rect x="6.4" y="11.6" width="3.2" height="3" rx="1.4" />
          </>
        ) : (
          <>
            <rect
              x="1"
              y="9.5"
              width="3.6"
              height="5"
              rx="1"
              opacity={filled(4)}
            />
            <rect
              x="6.2"
              y="6"
              width="3.6"
              height="8.5"
              rx="1"
              opacity={filled(3)}
            />
            <rect
              x="11.4"
              y="2.5"
              width="3.6"
              height="12"
              rx="1"
              opacity={filled(2)}
            />
          </>
        )}
      </svg>
    </span>
  )
}

/** How far a parent's sub-issues have got, as a ring filling clockwise from 12 o'clock. */
export function SubProgressRing({
  done,
  total,
}: {
  done: number
  total: number
}) {
  const radius = 5
  const circumference = 2 * Math.PI * radius
  const ratio = total > 0 ? Math.min(done / total, 1) : 0
  return (
    <svg
      className={cn(
        'h-3.5 w-3.5',
        done >= total ? 'text-green-500' : 'text-muted-foreground',
      )}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="7"
        cy="7"
        r={radius}
        stroke="currentColor"
        strokeWidth="1.5"
        opacity="0.3"
      />
      {/* Skipped at zero: a round cap on a zero-length dash still paints a dot. */}
      {ratio > 0 && (
        <circle
          cx="7"
          cy="7"
          r={radius}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${circumference * ratio} ${circumference}`}
          transform="rotate(-90 7 7)"
        />
      )}
    </svg>
  )
}

export function StateDot({
  state,
}: {
  state: Pick<IssueStateRecord, 'color' | 'isCompleted'>
}) {
  return (
    <span
      className="inline-block h-3 w-3 shrink-0 rounded-full border-2"
      style={{
        borderColor: state.color,
        background: state.isCompleted ? state.color : 'transparent',
      }}
      aria-hidden="true"
    />
  )
}

/** Who added the issue: a person for a user, a sparkle for an agent. */
export function SourceIcon({
  source,
  sourceLabel,
  createdByName,
}: {
  source: IssueSource
  sourceLabel: string | null
  createdByName: string | null
}) {
  const label =
    source === 'ai'
      ? `Added by ${sourceLabel ?? 'AI'}`
      : createdByName
        ? `Added by ${createdByName}`
        : 'Added by a user'
  const Icon = source === 'ai' ? Sparkles : User
  return (
    <span
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center',
        source === 'ai' ? 'text-violet-500' : 'text-muted-foreground',
      )}
      title={label}
      aria-label={label}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
    </span>
  )
}

/** Initials of the creator, for the row's avatar. */
export function CreatorAvatar({ name }: { name: string | null }) {
  if (!name) return null
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('')
  return (
    <span
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground"
      title={`Created by ${name}`}
      aria-label={`Created by ${name}`}
    >
      {initials}
    </span>
  )
}

export function LabelChip({ label }: { label: IssueLabelRecord }) {
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs leading-none"
      style={{
        borderColor: `${label.color}55`,
        color: label.color,
        background: `${label.color}1a`,
      }}
    >
      {label.name}
    </span>
  )
}

export function formatDay(iso: string): string {
  // UTC noon so a date-only string cannot slip a day in a negative timezone.
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}
