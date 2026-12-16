// @vitest-environment jsdom
import '@/components/clock-weather-card-weather-animation'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClockWeatherCardWeatherAnimation } from '@/components/clock-weather-card-weather-animation'

describe('weather animation workload', () => {
  let animation: ClockWeatherCardWeatherAnimation
  let resize: () => void
  let setIntersection: (isIntersecting: boolean) => void
  let frames: Map<number, FrameRequestCallback>
  const clearRect = vi.fn()

  beforeEach(() => {
    frames = new Map()
    let nextFrame = 0
    clearRect.mockClear()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback)
      return nextFrame
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        setIntersection = isIntersecting => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      observe(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('devicePixelRatio', 3)
    vi.spyOn(document, 'hidden', 'get')
      .mockReturnValue(false)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ clearRect, setTransform: vi.fn(), beginPath: vi.fn(), stroke: vi.fn(), fill: vi.fn() } as unknown as CanvasRenderingContext2D)
  })

  afterEach(() => {
    animation?.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function mount(): Promise<void> {
    animation = document.createElement('clock-weather-card-weather-animation') as ClockWeatherCardWeatherAnimation
    animation.effects = {}
    Object.defineProperties(animation, { clientWidth: { value: 400 }, clientHeight: { value: 200 } })
    document.body.append(animation)
    await animation.updateComplete
    resize()
    clearRect.mockClear()
  }

  function frameAt(ms: number): void {
    const ready = [...frames.values()]
    frames.clear()
    ready.forEach(callback => callback(ms))
  }

  it('draws at about 30 fps and caps canvas resolution on a high-density screen', async () => {
    await mount()
    const canvas = animation.querySelector('canvas')!
    expect([canvas.width, canvas.height])
      .toEqual([600, 300])

    for (let frame = 0; frame < 60; frame++) frameAt(frame * 1000 / 60)
    expect(clearRect)
      .toHaveBeenCalledTimes(30)
  })

  it('pauses offscreen and when the page is hidden, then resumes when visible', async () => {
    await mount()
    setIntersection(false)
    expect(frames.size)
      .toBe(0)
    frameAt(1000)
    expect(clearRect)
      .not.toHaveBeenCalled()

    setIntersection(true)
    frameAt(2000)
    expect(clearRect)
      .toHaveBeenCalledOnce()

    vi.spyOn(document, 'hidden', 'get')
      .mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(frames.size)
      .toBe(0)

    vi.spyOn(document, 'hidden', 'get')
      .mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    frameAt(3000)
    expect(clearRect)
      .toHaveBeenCalledTimes(2)
  })
})
