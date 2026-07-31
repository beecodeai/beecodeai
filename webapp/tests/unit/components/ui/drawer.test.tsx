import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer'

describe('DrawerContent', () => {
  it('uses the shared height limits and safe-area padding', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="drawer">
          <DrawerTitle>测试 Sheet</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )

    const drawer = screen.getByTestId('drawer')
    expect(drawer).toHaveClass('min-h-[30vh]', 'max-h-[70vh]')
    expect(drawer).toHaveStyle({
      paddingBottom: 'max(var(--safe-area-bottom), 0px)',
      paddingLeft: 'max(var(--safe-area-left), 0px)',
      paddingRight: 'max(var(--safe-area-right), 0px)',
    })
  })
})
