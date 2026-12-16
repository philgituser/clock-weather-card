// @vitest-environment jsdom
import '@/components/clock-weather-card-forecast-strip'
import '@/components/clock-weather-card-forecast-list'

import type { HomeAssistant } from 'custom-card-helpers'
import { DateTime } from 'luxon'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ForecastRow } from '@/components/abstract-forecast-section'
import hassService from '@/service/hass-service'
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
  afterEach(() => vi.restoreAllMocks())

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

  it('keeps hourly rows and solar calculations through ordinary ticks and a sun state refresh', () => {
    const section = document.createElement('clock-weather-card-forecast-strip') as unknown as ForecastHarness
    const timeZone = 'Europe/Berlin'
    const at = (time: string): DateTime => DateTime.fromISO(`2026-03-28T${time}`, { zone: timeZone })
    const sun = { state: 'above_horizon', attributes: {
      next_rising: '2026-03-29T06:30:00+02:00',
      next_setting: '2026-03-28T18:30:00+01:00',
    } }
    section.hass = {
      states: { 'weather.home': { state: 'sunny', attributes: { temperature_unit: '°C' } }, 'sun.sun': sun },
      config: { time_zone: timeZone, unit_system: { temperature: '°C' } },
      language: 'en',
    } as unknown as HomeAssistant
    section.config = resolveConfig({ type: 'custom:clock-weather-card', entity: 'weather.home' }, section.hass)
    section.forecasts = ['17:00', '18:00', '19:00', '20:00'].map(time =>
      ({ datetime: at(time)
        .toISO()!, temperature: 20, condition: 'sunny' }))
    section.currentDate = at('17:50')
    const classify = vi.spyOn(hassService, 'isNightAt')
    const solarEvents = vi.spyOn(hassService, 'getNextSunEvents')

    const rows = section.visibleRows(3, 'HH:mm')
    expect(rows.map(row => row.isNight))
      .toEqual([false, false, true])
    expect(classify)
      .toHaveBeenCalledTimes(2)
    expect(solarEvents)
      .toHaveBeenCalledTimes(1)

    section.currentDate = at('17:51')
    section.hass = {
      ...section.hass,
      states: { ...section.hass.states, 'sun.sun': { ...section.hass.states['sun.sun'], attributes: { ...sun.attributes, elevation: 4 } } },
    }
    expect(section.visibleRows(3, 'HH:mm'))
      .toBe(rows)
    expect(classify)
      .toHaveBeenCalledTimes(2)

    section.currentDate = at('18:00')
    expect(section.visibleRows(3, 'HH:mm')
      .map(row => row.label))
      .toEqual(['Now', '19:00', '20:00'])
    expect(classify)
      .toHaveBeenCalledTimes(3)
    expect(solarEvents)
      .toHaveBeenCalledTimes(1)

    section.hass = {
      ...section.hass,
      states: { ...section.hass.states, 'sun.sun': {
        ...section.hass.states['sun.sun'],
        state: 'below_horizon',
        attributes: { ...sun.attributes, next_setting: '2026-03-29T19:33:00+02:00' },
      } },
    }
    expect(section.visibleRows(3, 'HH:mm')
      .map(row => row.isNight))
      .toEqual([true, false, true])
    expect(solarEvents)
      .toHaveBeenCalledTimes(2)
  })

  it('keeps daily rows until the local date rolls over', () => {
    const section = document.createElement('clock-weather-card-forecast-list') as unknown as ForecastHarness
    const timeZone = 'Australia/Brisbane'
    section.hass = {
      states: { 'weather.home': { state: 'clear-night', attributes: { temperature_unit: '°C' } }, 'sun.sun': { state: 'below_horizon' } },
      config: { time_zone: timeZone, unit_system: { temperature: '°C' } },
      language: 'en',
    } as unknown as HomeAssistant
    section.config = resolveConfig({ type: 'custom:clock-weather-card', entity: 'weather.home' }, section.hass)
    section.forecasts = [
      { datetime: '2026-04-01T00:00:00+10:00', temperature: 20, condition: 'sunny' },
      { datetime: '2026-04-02T00:00:00+10:00', temperature: 22, condition: 'sunny' },
    ]
    section.currentDate = DateTime.fromISO('2026-04-01T23:58:00', { zone: timeZone })
    const before = section.visibleRows(2, 'HH:mm')
    section.currentDate = section.currentDate.plus({ minutes: 1 })
    expect(section.visibleRows(2, 'HH:mm'))
      .toBe(before)
    section.currentDate = section.currentDate.plus({ minutes: 1 })
    const after = section.visibleRows(2, 'HH:mm')
    expect(after)
      .toHaveLength(1)
    expect(after[0].forecast)
      .toBe(before[1].forecast)
    expect(after[0].isNight)
      .toBe(true)
  })
})
