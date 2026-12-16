// @vitest-environment jsdom
import '@/components/clock-weather-card-forecast-strip'

import type { HomeAssistant } from 'custom-card-helpers'
import { DateTime } from 'luxon'
import { describe, expect, it } from 'vitest'

import type { ForecastRow } from '@/components/abstract-forecast-section'
import type { ResolvedConfig, WeatherForecast } from '@/types'
import { resolveConfig } from '@/utils/config'

type ForecastHarness = {
  config: ResolvedConfig
  hass: HomeAssistant
  currentDate: DateTime
  forecasts: WeatherForecast[]
  visibleRows: (count: number, pattern: string) => ForecastRow[]
}

describe('forecast normalization', () => {
  it('reuses readings across clock ticks and rebuilds them when the payload or source unit changes', () => {
    const section = document.createElement('clock-weather-card-forecast-strip') as unknown as ForecastHarness
    section.hass = {
      states: { 'weather.home': { state: 'sunny', attributes: { temperature_unit: '°C' } } },
      config: { time_zone: 'UTC', unit_system: { temperature: '°C' } },
      language: 'en',
    } as unknown as HomeAssistant
    section.config = resolveConfig({ type: 'custom:clock-weather-card', entity: 'weather.home' }, section.hass)
    section.currentDate = DateTime.fromISO('2026-04-01T08:00:00Z', { zone: 'UTC' })
    section.forecasts = [
      { datetime: '2026-04-01T08:00:00Z', temperature: 20, condition: 'sunny' },
      { datetime: '2026-04-01T09:00:00Z', temperature: 22, condition: 'sunny' },
      { datetime: '2026-04-01T10:00:00Z', temperature: 24, condition: 'sunny' },
    ]

    const first = section.visibleRows(2, 'HH:mm')
    section.currentDate = section.currentDate.plus({ hours: 1 })
    const next = section.visibleRows(2, 'HH:mm')
    expect(next[0].forecast)
      .toBe(first[1].forecast)
    expect(next[0].isCurrent)
      .toBe(true)

    section.forecasts = section.forecasts.map(row => ({ ...row, temperature: 68 }))
    const refreshed = section.visibleRows(2, 'HH:mm')
    expect(refreshed[0].forecast.temperature)
      .toBe(68)

    const weather = section.hass.states['weather.home']
    section.hass = {
      ...section.hass,
      states: { 'weather.home': { ...weather, attributes: { ...weather.attributes, temperature_unit: '°F' } } },
    }
    expect(section.visibleRows(2, 'HH:mm')[0].forecast.temperature)
      .toBe(20)
  })
})
