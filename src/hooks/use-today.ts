// src/hooks/use-today.ts
// Today's local date (YYYY-MM-DD) that rolls over at local midnight, so a page
// left open overnight flips its "overdue" marks without a reload.

import { useEffect, useState } from 'react'
import {
  isoPlusDays,
  msUntilNextLocalMidnight,
} from '@/lib/issue-board/list-model'

export function useToday(): string {
  const [today, setToday] = useState(() => isoPlusDays(0))

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const arm = () => {
      // A second past midnight guards against the timer firing a hair early.
      timer = setTimeout(() => {
        setToday(isoPlusDays(0))
        arm()
      }, msUntilNextLocalMidnight() + 1000)
    }
    arm()
    return () => clearTimeout(timer)
  }, [])

  return today
}
