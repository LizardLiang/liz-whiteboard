// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SourceIcon } from './issue-visuals'

afterEach(cleanup)

describe('SourceIcon', () => {
  it.each([null, '', '   '])(
    'names an agent issue with source label %j "AI", not a user',
    (sourceLabel) => {
      render(
        <SourceIcon
          source="ai"
          sourceLabel={sourceLabel}
          createdByName="Ann"
        />,
      )
      expect(screen.getByLabelText('Added by AI')).toBeTruthy()
    },
  )
})
