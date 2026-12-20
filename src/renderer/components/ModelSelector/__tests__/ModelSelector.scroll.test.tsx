import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as IconLibrary from '@cherrystudio/ui/icons'
import type { UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { ModelSelector } from '../ModelSelector'
import type { ModelSelectorModelItem, UseModelSelectorDataOptions } from '../types'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@cherrystudio/ui/icons', async (importOriginal) => ({
  ...(await importOriginal<typeof IconLibrary>()),
  useIcon: () => undefined
}))
vi.mock('../useModelSelectorData', () => ({
  useModelSelectorData: ({ selectedModelIds = [] }: UseModelSelectorDataOptions) => ({
    availableTags: [],
    getModelPresentation: () => ({ tags: [] }),
    isLoading: false,
    isPinActionDisabled: false,
    listItems: items,
    modelItems: items,
    navigableItems: items,
    pinnedIds: [],
    refetchModels: async () => {},
    refetchPinnedModels: async () => {},
    refetchProviders: async () => {},
    resetTags: () => {},
    resolvedSelectedModelIds: selectedModelIds,
    selectableModelsById: new Map(items.map((item) => [item.modelId, item.model])),
    selectedTags: [],
    sortedProviders: [provider],
    tagSelection: {},
    togglePin: async () => {},
    toggleTag: () => {},
    visibleSelectedModelIdSet: new Set(selectedModelIds)
  })
}))

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  apiKeys: [],
  authType: 'api-key',
  reportsActualCost: false,
  settings: {},
  isEnabled: true
}
const items: ModelSelectorModelItem[] = Array.from({ length: 44 }, (_, index) => {
  const id = `openai::model-${index}` as UniqueModelId
  return {
    key: id,
    type: 'model',
    groupKind: 'provider',
    provider,
    modelId: id,
    modelIdentifier: `model-${index}`,
    isPinned: false,
    showIdentifier: false,
    model: {
      id,
      providerId: provider.id,
      name: `Model ${index}`,
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
  }
})
const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

let viewportHeight: number

beforeEach(() => {
  viewportHeight = 200
  vi.useFakeTimers({ shouldAdvanceTime: true })
  // Supply browser geometry while retaining the real portal and virtualizer lifecycles.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-index') ? 36 : viewportHeight
  })
  const getRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('dynamic-virtual-list') ? new DOMRect(0, 0, 400, viewportHeight) : getRect.call(this)
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight)
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(items.length * 36)
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: function (this: HTMLElement, options: ScrollToOptions) {
      if (this.scrollTop === (options.top ?? 0)) return
      this.scrollTop = options.top ?? 0
      fireEvent.scroll(this)
    }
  })
})

afterEach(async () => {
  cleanup()
  Reflect.deleteProperty(document, 'elementFromPoint')
  // Flush the virtualizer scroll debounce before the DOM environment is torn down.
  await act(() => vi.runOnlyPendingTimersAsync())
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
})

// The shell mounts its portal after the selector's initial layout effect.
it.each(['destroy', 'lazy-keep'] as const)('reveals the current model on opening a %s list', async (mountStrategy) => {
  const view = (open: boolean, index: number) => (
    <ModelSelector
      open={open}
      multiple={false}
      value={items[index].model}
      mountStrategy={mountStrategy}
      trigger={<button type="button">Choose model</button>}
      onSelect={vi.fn()}
    />
  )
  const { rerender } = render(view(false, 40))
  const viewport = () => document.querySelector('.dynamic-virtual-list') as HTMLElement
  rerender(view(true, 40))
  await waitFor(() => expect(viewport()?.scrollTop).toBeGreaterThan(1200))
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Model 40')

  rerender(view(false, 20))
  rerender(view(true, 20))
  await waitFor(() => {
    expect(viewport()?.scrollTop).toBeGreaterThan(500)
    expect(viewport()?.scrollTop).toBeLessThan(1000)
  })
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Model 20')
})

async function openHoveredList() {
  const onSelect = vi.fn()
  render(
    <ModelSelector
      open
      multiple={false}
      value={items[0].model}
      mountStrategy="lazy-keep"
      trigger={<button type="button">Choose model</button>}
      onSelect={onSelect}
    />
  )
  const first = await screen.findByText('Model 1')
  await act(() => vi.advanceTimersByTimeAsync(200))
  const viewport = document.querySelector('.dynamic-virtual-list') as HTMLElement
  const pointer = { clientX: 80, clientY: 54 }
  const activeOption = () =>
    document.getElementById(document.querySelector('[aria-activedescendant]')!.getAttribute('aria-activedescendant')!)
  fireEvent.mouseEnter(first, pointer)
  expect(activeOption()).toHaveTextContent(/Model 1$/)

  // JSDOM has no hit testing. Keep the pointer fixed as real virtual rows move beneath it.
  const hitTest = vi.fn((x: number, y: number): Element | null =>
    x === pointer.clientX && y === pointer.clientY
      ? screen.queryByText(`Model ${Math.floor((viewport.scrollTop + y) / 36)}`)
      : null
  )
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hitTest })
  const scrollAway = (top = 720) => {
    fireEvent.wheel(viewport, { ...pointer, deltaY: top })
    viewport.scrollTo({ top })
  }
  const enter = () => fireEvent.keyDown(window, { key: 'Enter' })
  return { activeOption, enter, hitTest, onSelect, scrollAway, viewport }
}

it('tracks the visible model under a stationary pointer once scrolling settles', async () => {
  const { activeOption, enter, onSelect, scrollAway } = await openHoveredList()
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 21')
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[21].model)
})

it('selects the visible model even when Enter precedes scroll idle', async () => {
  const { enter, onSelect, scrollAway } = await openHoveredList()
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(50))
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[21].model)
})

async function scrollToRowGap() {
  const list = await openHoveredList()
  // At y=54, scrolling 19px puts the pointer 1px into Model 2's outer padding.
  const next = screen.getByText('Model 2')
  const gap = next.closest('[data-model-selector-row]')!.parentElement!
  list.hitTest.mockReturnValue(gap)
  list.scrollAway(19)
  return { ...list, gap, next }
}

it('confirms the visible active model when Enter is pressed over a row gap during scrolling', async () => {
  const { enter, onSelect } = await scrollToRowGap()
  await act(() => vi.advanceTimersByTimeAsync(50))
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('keeps focus in a row gap after scrolling settles until the pointer enters the next row', async () => {
  const { activeOption, gap, next } = await scrollToRowGap()
  await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent(/Model 1$/)
  fireEvent.mouseOut(gap, { relatedTarget: next })
  expect(activeOption()).toHaveTextContent(/Model 2$/)
})

it('reveals an off-screen active model before confirming when the pointer misses all options', async () => {
  const { activeOption, enter, hitTest, onSelect, scrollAway, viewport } = await openHoveredList()
  hitTest.mockReturnValue(viewport)
  scrollAway()
  await act(() => vi.advanceTimersByTimeAsync(150))
  enter()
  expect(onSelect).not.toHaveBeenCalled()
  expect(viewport.scrollTop).toBeLessThanOrEqual(36)
  expect(activeOption()).toHaveTextContent(/Model 1$/)
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('keeps the keyboard target when PageDown scrolls beneath a stationary pointer', async () => {
  const { activeOption, enter, onSelect, viewport } = await openHoveredList()
  fireEvent.keyDown(window, { key: 'PageDown' })
  await act(() => vi.advanceTimersByTimeAsync(250))
  expect(viewport.scrollTop).toBeGreaterThan(200)
  expect(activeOption()).toHaveTextContent('Model 13')
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[13].model)
})

it('confirms a hovered model without scrolling', async () => {
  const { enter, onSelect } = await openHoveredList()
  enter()
  expect(onSelect).toHaveBeenCalledWith(items[1].model)
})

it('accepts immediate hover after ArrowDown stays within the viewport', async () => {
  const { activeOption, enter, onSelect, viewport } = await openHoveredList()
  fireEvent.keyDown(window, { key: 'ArrowDown' })
  await act(() => vi.advanceTimersByTimeAsync(20))
  expect(viewport.scrollTop).toBe(0)
  expect(activeOption()).toHaveTextContent(/Model 2$/)
  const target = screen.getByText('Model 3')
  const point = { clientX: 80, clientY: 126 }
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...point }))
  fireEvent.mouseEnter(target, point)
  expect(activeOption()).toHaveTextContent(/Model 3$/)
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[3].model)
})

async function revealClippedModel() {
  viewportHeight = 348
  const list = await openHoveredList()
  const { activeOption, enter, hitTest, onSelect, scrollAway, viewport } = list
  scrollAway(10 * 36 + 10 - viewportHeight)
  await act(() => vi.advanceTimersByTimeAsync(150))
  const pointer = { clientX: 80, clientY: viewportHeight - 5 }
  fireEvent.mouseEnter(screen.getByText('Model 10'), pointer)
  expect(activeOption()).toHaveTextContent('Model 10')

  // Chromium updates scrollTop before dispatching scroll on a later frame.
  Object.defineProperty(viewport, 'scrollTo', {
    value: ({ top }: ScrollToOptions) => {
      viewport.scrollTop = top ?? 0
    }
  })
  enter()
  expect(onSelect).not.toHaveBeenCalled()
  expect(viewport.scrollTop + viewportHeight).toBeGreaterThanOrEqual(11 * 36)
  const underneath = screen.getByText('Model 14')
  expect(Math.floor((viewport.scrollTop + pointer.clientY) / 36)).toBe(14)
  hitTest.mockReturnValue(underneath)
  const hover = (target = underneath, point = pointer) => {
    // JSDOM lacks PointerEvent, so use a bubbling mouse event to preserve client coordinates.
    fireEvent(
      target,
      new MouseEvent('pointermove', { bubbles: true, clientX: point.clientX + 0.5, clientY: point.clientY + 0.5 })
    )
    fireEvent.mouseEnter(target, point)
  }
  return { ...list, hover, pointer }
}

it('keeps the clipped model through stationary hover before, during and after reveal scrolling', async () => {
  const { activeOption, enter, hover, onSelect, viewport } = await revealClippedModel()
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  fireEvent.scroll(viewport)
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[10].model)
})

it.each([true, false])('confirms the revealed model after late scroll events (idle: %s)', async (idle) => {
  const { activeOption, enter, onSelect, viewport } = await revealClippedModel()
  await act(() => vi.advanceTimersByTimeAsync(160))
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(50))
  viewport.scrollTop += 2
  fireEvent.scroll(viewport)
  if (idle) await act(() => vi.advanceTimersByTimeAsync(150))
  expect(activeOption()).toHaveTextContent('Model 10')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[10].model)
})

it('resumes hover only when the pointer moves after revealing a clipped model', async () => {
  const { activeOption, hover, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')
  hover(screen.getByText('Model 13'), { ...pointer, clientY: pointer.clientY - 36 })
  expect(activeOption()).toHaveTextContent('Model 13')
})

it('resumes hover on movement within the same row after reveal scrolling settles', async () => {
  const { activeOption, enter, hover, onSelect, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  await act(() => vi.advanceTimersByTimeAsync(150))
  hover()
  expect(activeOption()).toHaveTextContent('Model 10')

  const target = screen.getByText('Model 14')
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer, clientX: pointer.clientX + 8 }))
  expect.soft(activeOption()).toHaveTextContent('Model 14')
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
})

it.each([true, false])('tracks movement within the same row during reveal scrolling (idle: %s)', async (idle) => {
  const { activeOption, enter, hover, onSelect, pointer, viewport } = await revealClippedModel()
  fireEvent.scroll(viewport)
  hover()
  const target = screen.getByText('Model 14')
  fireEvent(target, new MouseEvent('pointermove', { bubbles: true, ...pointer, clientX: pointer.clientX + 8 }))
  if (idle) {
    await act(() => vi.advanceTimersByTimeAsync(150))
    expect.soft(activeOption()).toHaveTextContent('Model 14')
  }
  enter()
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(items[14].model)
})
