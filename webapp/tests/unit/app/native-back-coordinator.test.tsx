import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigationType } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  addListener: vi.fn(),
  minimizeApp: vi.fn(),
  exitApp: vi.fn(),
  cancelServerSwitch: vi.fn(),
  useAppRuntime: vi.fn(),
}))

vi.mock('@/utils/platform', () => ({ isCapacitor: () => true }))
vi.mock('@/app/app-controller', () => ({ useAppRuntime: mocks.useAppRuntime }))
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: mocks.addListener,
    minimizeApp: mocks.minimizeApp,
    exitApp: mocks.exitApp,
  },
}))

import { NativeBackCoordinator } from '@/app/native-back-coordinator'

type BackHandler = (event: { canGoBack: boolean }) => void

function LocationProbe() {
  const location = useLocation()
  const navigationType = useNavigationType()
  return <p>{`${location.pathname}${location.search}:${navigationType}`}</p>
}

async function registeredBackHandler(): Promise<BackHandler> {
  await waitFor(() => expect(mocks.addListener).toHaveBeenCalledOnce())
  return mocks.addListener.mock.calls[0][1] as BackHandler
}

describe('NativeBackCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useAppRuntime.mockReturnValue({
      status: 'ready',
      setupCanGoBack: false,
      cancelServerSwitch: mocks.cancelServerSwitch,
    })
    mocks.addListener.mockResolvedValue({ remove: vi.fn() })
  })

  it('replaces the About page with its explicit parent without registering again', async () => {
    render(
      <MemoryRouter initialEntries={['/home?tab=profile', '/about']} initialIndex={1}>
        <NativeBackCoordinator />
        <LocationProbe />
      </MemoryRouter>,
    )
    const backHandler = await registeredBackHandler()

    act(() => backHandler({ canGoBack: true }))

    expect(screen.getByText('/home?tab=profile:REPLACE')).toBeInTheDocument()
    expect(mocks.addListener).toHaveBeenCalledOnce()
  })

  it('minimizes ready home first and exits on a second press within two seconds', async () => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(10_000).mockReturnValueOnce(11_500)
    render(
      <MemoryRouter initialEntries={['/home']}>
        <NativeBackCoordinator />
      </MemoryRouter>,
    )
    const backHandler = await registeredBackHandler()

    act(() => backHandler({ canGoBack: true }))
    expect(mocks.minimizeApp).toHaveBeenCalledOnce()
    expect(mocks.exitApp).not.toHaveBeenCalled()

    act(() => backHandler({ canGoBack: true }))
    expect(mocks.exitApp).toHaveBeenCalledOnce()
  })

  it('uses WebView history on a ready child route', async () => {
    const historyBack = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <NativeBackCoordinator />
      </MemoryRouter>,
    )
    const backHandler = await registeredBackHandler()

    act(() => backHandler({ canGoBack: true }))

    expect(historyBack).toHaveBeenCalledOnce()
    expect(mocks.minimizeApp).not.toHaveBeenCalled()
  })

  it('cancels Server switching instead of minimizing the app', async () => {
    mocks.useAppRuntime.mockReturnValue({
      status: 'setup',
      setupCanGoBack: true,
      cancelServerSwitch: mocks.cancelServerSwitch,
    })
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <NativeBackCoordinator />
      </MemoryRouter>,
    )
    const backHandler = await registeredBackHandler()

    act(() => backHandler({ canGoBack: false }))

    expect(mocks.cancelServerSwitch).toHaveBeenCalledOnce()
    expect(mocks.minimizeApp).not.toHaveBeenCalled()
    expect(mocks.exitApp).not.toHaveBeenCalled()
  })

  it('removes a listener that finishes registering after unmount', async () => {
    let finishRegistration: (handle: { remove: () => Promise<void> }) => void = () => undefined
    mocks.addListener.mockReturnValue(
      new Promise((resolve) => {
        finishRegistration = resolve
      }),
    )
    const remove = vi.fn().mockResolvedValue(undefined)
    const view = render(
      <MemoryRouter initialEntries={['/home']}>
        <NativeBackCoordinator />
      </MemoryRouter>,
    )
    await waitFor(() => expect(mocks.addListener).toHaveBeenCalledOnce())

    view.unmount()
    await act(async () => finishRegistration({ remove }))

    expect(remove).toHaveBeenCalledOnce()
  })
})
