import '@/components/clock-weather-card-divider'
import '@/components/clock-weather-card-error'

import { consume } from '@lit/context'
import type { HomeAssistant } from 'custom-card-helpers'
import type { HassEntity } from 'home-assistant-js-websocket/dist/types.js'
import type { PropertyValues, TemplateResult } from 'lit'
import { html } from 'lit'
import { property, state } from 'lit/decorators.js'
import { DateTime } from 'luxon'

import AbstractClockWeatherCardComponent from '@/components/abstract-clock-weather-card-components'
import { configContext, hassContext } from '@/context'
import forecastSubscriptionService from '@/service/forecast-subscription-service'
import type { SunEvents } from '@/service/hass-service'
import hassService from '@/service/hass-service'
import logger from '@/service/logger'
import translationsService from '@/service/translations-service'
import type { ForecastType, ResolvedConfig, SectionForecastType, WeatherForecast } from '@/types'
import { forecastAttributeNotFound, forecastNotSupported } from '@/utils/errors'
import { mergeHourly, mergeTwiceDaily } from '@/utils/forecast-aggregation'
import { minuteChanged } from '@/utils/luxon'
import { convertTemperature } from '@/utils/temperature'

export interface ForecastRow {
  forecast: WeatherForecast
  at: DateTime
  isCurrent: boolean
  label: string
  isNight: boolean
}

type TimedForecast = Pick<ForecastRow, 'forecast' | 'at'>

interface ForecastSun {
  entityId: string
  timeZone: string
  nextRising: string | null
  nextSetting: string | null
  events?: SunEvents
  nightByTime: WeakMap<DateTime, boolean>
}

interface VisibleForecast {
  timed: TimedForecast[]
  bucket: number | string | null
  count: number
  timePattern: string
  labelToday: boolean
  sun: ForecastSun | undefined
  isNightNow: boolean
  rows: ForecastRow[]
}

abstract class AbstractForecastSection extends AbstractClockWeatherCardComponent {
  @consume({ context: hassContext, subscribe: true }) @state() protected hass!: HomeAssistant
  @consume({ context: configContext, subscribe: true }) @state() protected config!: ResolvedConfig
  // Forecast rows only change per minute, so per-second clock ticks must not recompute them.
  @property({ attribute: false, hasChanged: minuteChanged }) public currentDate!: DateTime
  @state() protected forecasts: WeatherForecast[] = []
  // Reflected so e2e tests can wait for the first forecast payload.
  @property({ type: Boolean, reflect: true, attribute: 'data-loaded' }) private _loaded = false

  private unsubscribe: (() => void) | null = null
  private subscribedKey: string | null = null
  private failedEntityState: HassEntity | null = null
  private normalizedForecasts?: {
    payload: WeatherForecast[]
    config: ResolvedConfig
    sourceUnit: string | null
    rows: TimedForecast[]
  }
  private forecastSun?: ForecastSun
  private visibleForecast?: VisibleForecast

  protected abstract resolveForecastType(): SectionForecastType
  protected abstract resolveEntityId(): string
  protected abstract renderForecast(entityId: string, forecastType: SectionForecastType): TemplateResult
  protected abstract renderSkeleton(): TemplateResult
  protected abstract requiredAttribute(): string | null

  public render(): TemplateResult {
    const entityId = this.resolveEntityId()
    const forecastType = this.resolveForecastType()
    if (!this._sourceForecastType(entityId, forecastType)) {
      return this._renderWarning(forecastNotSupported(entityId, forecastType))
    }
    if (!this._loaded) return this.renderSkeleton()
    const attribute = this.requiredAttribute()
    if (attribute !== null && this.forecasts.length > 0 && !this.forecasts.some(forecast => attribute in forecast)) {
      return this._renderWarning(forecastAttributeNotFound(entityId, attribute))
    }
    return this.renderForecast(entityId, forecastType)
  }

  public connectedCallback(): void {
    super.connectedCallback()
    this._syncSubscription()
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback()
    this._unsubscribe()
  }

  public willUpdate(changed: PropertyValues): void {
    if (changed.has('config') || changed.has('hass')) {
      this._syncSubscription()
    }
  }

  protected shouldUpdate(changed: PropertyValues<this>): boolean {
    const previous = this.visibleForecast
    if (!previous || changed.size !== 1 || !changed.has('currentDate')) return true
    return this.visibleRows(previous.count, previous.timePattern, previous.labelToday) !== previous.rows
      || this.sunMarkerChanged(changed.get('currentDate') as DateTime)
  }

  protected sunMarkerChanged(_previous: DateTime): boolean {
    return false
  }

  /** Hourly: the entry at or before now ("Now") plus upcoming hours. Daily: today ("Today") onwards. Temperatures are in the configured unit. */
  protected visibleRows(count: number, timePattern: string, labelToday = true): ForecastRow[] {
    const now = this.currentDate
    const { locale, sun_entity } = this.config
    const timed = this.getNormalizedForecasts()
    const bucket = this.resolveForecastType() === 'hourly' ? timed.findIndex(({ at }) => at > now) : now.toISODate()
    const sun = typeof bucket === 'number' ? this.getForecastSun() : undefined
    const isNightNow = hassService.isNight(this.hass, sun_entity)
    const cached = this.visibleForecast
    if (cached && cached.timed === timed && cached.bucket === bucket && cached.count === count && cached.timePattern === timePattern
      && cached.labelToday === labelToday && cached.sun === sun && cached.isNightNow === isNightNow
      // Check the visible flags too, in case the provider returns hourly entries out of order.
      && (typeof bucket !== 'number' || cached.rows.every(row => row.isCurrent === (row.at <= now)))) return cached.rows

    const warnIfNoRows = (rowCount: number): void => {
      if (rowCount > 0 || timed.length === 0) return
      logger.warn(`No current or upcoming ${this.resolveForecastType()} forecast entries for "${this.resolveEntityId()}"`)
    }

    let rows: ForecastRow[]
    if (typeof bucket === 'number') {
      const start = Math.max(0, bucket - 1)
      const nowLabel = translationsService.t(locale, 'misc.now')
      rows = (bucket === -1 ? [] : timed.slice(start, start + count))
        .map(({ forecast, at }) => {
          const isCurrent = at <= now
          return {
            forecast,
            at,
            isCurrent,
            label: isCurrent ? nowLabel : at.toFormat(timePattern),
            // The "Now" entry may have started before sunrise/sunset, so it follows the live sun state like the header.
            isNight: isCurrent ? isNightNow : this.isFutureNight(sun!, at),
          }
        })
    } else {
      const todayLabel = translationsService.t(locale, 'misc.today')
      rows = timed.filter(({ at }) => at.toISODate()! >= bucket!)
        .slice(0, count)
        .map(({ forecast, at }) => {
          const isCurrent = at.toISODate() === bucket
          return {
            forecast,
            at,
            isCurrent,
            label: isCurrent && labelToday ? todayLabel : at.toFormat('ccc'),
            // A daily entry's `datetime` is only a day marker, so day/night can't be derived from it.
            isNight: isCurrent && isNightNow,
          }
        })
    }
    warnIfNoRows(rows.length)
    this.visibleForecast = { timed, bucket, count, timePattern, labelToday, sun, isNightNow, rows }
    return rows
  }

  private getForecastSun(): ForecastSun {
    const { sun_entity: entityId, timeZone } = this.config
    const nextRising = hassService.getEntityAttributeString(this.hass, entityId, 'next_rising')
    const nextSetting = hassService.getEntityAttributeString(this.hass, entityId, 'next_setting')
    const cached = this.forecastSun
    if (cached && cached.entityId === entityId && cached.timeZone === timeZone && cached.nextRising === nextRising && cached.nextSetting === nextSetting) return cached
    return this.forecastSun = { entityId, timeZone, nextRising, nextSetting, nightByTime: new WeakMap() }
  }

  protected getForecastSunEvents(sun = this.getForecastSun()): SunEvents {
    return sun.events ??= hassService.getNextSunEvents(this.hass, sun.entityId, sun.timeZone)
  }

  private isFutureNight(sun: ForecastSun, at: DateTime): boolean {
    const cached = sun.nightByTime.get(at)
    if (cached !== undefined) return cached
    const isNight = hassService.isNightAt(at, this.getForecastSunEvents(sun))
    sun.nightByTime.set(at, isNight)
    return isNight
  }

  private getNormalizedForecasts(): TimedForecast[] {
    const sourceUnit = hassService.getEntityAttributeString(this.hass, this.resolveEntityId(), 'temperature_unit')
    const cached = this.normalizedForecasts
    if (cached && cached.payload === this.forecasts && cached.config === this.config && cached.sourceUnit === sourceUnit) return cached.rows

    const { locale, timeZone, temperatureUnit } = this.config
    const convert = (t: number): number => convertTemperature(t, sourceUnit, temperatureUnit)
    const rows = this.forecasts.map(forecast => ({
      forecast: Object.fromEntries(Object.entries(forecast)
        .map(([key, value]) => [key, typeof value === 'number' && (key === 'templow' || hassService.isWeatherTemperatureAttribute(key)) ? convert(value) : value])) as unknown as WeatherForecast,
      at: DateTime.fromISO(forecast.datetime)
        .setLocale(locale)
        .setZone(timeZone),
    }))
    this.normalizedForecasts = { payload: this.forecasts, config: this.config, sourceUnit, rows }
    return rows
  }

  protected forecastAttributeUnit(attribute: string): string | null {
    return hassService.isWeatherTemperatureAttribute(attribute)
      ? this.config.temperatureUnit
      : hassService.getForecastAttributeUnit(this.hass, this.resolveEntityId(), attribute)
  }

  private _renderWarning(error: Error): TemplateResult {
    return html`
      <clock-weather-card-divider></clock-weather-card-divider>
      <clock-weather-card-error severity="warning" .message=${error.message}></clock-weather-card-error>
    `
  }

  private _syncSubscription(): void {
    // An update already queued when the card swaps to its error view still runs after disconnect.
    if (!this.isConnected || !this.hass || !this.config) return
    const entityId = this.resolveEntityId()
    const forecastType = this.resolveForecastType()
    const sourceType = this._sourceForecastType(entityId, forecastType)

    if (!sourceType) {
      logger.debug(`"${entityId}" does not support ${forecastType} forecasts, skipping subscription`)
      if (this.unsubscribe) {
        this._unsubscribe()
        this.forecasts = []
      }
      this._loaded = true
      return
    }

    const { timeZone } = this.config
    // Hourly entries are grouped into days in the configured time zone, so a zone change must re-aggregate them.
    const key = `${entityId}|${sourceType}|${timeZone}`
    // A failed subscription is retried once the entity's state changes, e.g. when its integration finished loading.
    if (this.unsubscribe && this.subscribedKey === key && (!this.failedEntityState || this.failedEntityState === this.hass.states[entityId])) return

    this._unsubscribe()
    this.forecasts = []
    this._loaded = false
    this.unsubscribe = forecastSubscriptionService.subscribe(this.hass, entityId, sourceType, received => {
      const forecasts = received && this._toSectionForecasts(received, sourceType, forecastType, timeZone)
      if (forecasts) logger.debug(`Received ${forecasts.length} ${forecastType} forecast entries`, entityId)
      else this.failedEntityState = this.hass.states[entityId]
      forecasts?.filter(f => typeof f.temperature !== 'number' || typeof f.condition !== 'string')
        .forEach(f => logger.warn(`${forecastType} forecast entry of "${entityId}" at ${f.datetime} has no temperature or condition`))
      this.forecasts = forecasts ?? []
      this._loaded = true
    })
    this.subscribedKey = key
  }

  // Some providers offer no daily forecast, but a twice-daily or hourly one that merges into it.
  private _sourceForecastType(entityId: string, forecastType: SectionForecastType): ForecastType | null {
    if (hassService.supportsForecast(this.hass, entityId, forecastType)) return forecastType
    if (forecastType !== 'daily') return null
    return (['twice_daily', 'hourly'] as const).find(type => hassService.supportsForecast(this.hass, entityId, type)) ?? null
  }

  private _toSectionForecasts(received: WeatherForecast[], sourceType: ForecastType, forecastType: SectionForecastType, timeZone: string): WeatherForecast[] {
    if (sourceType === forecastType) return received
    if (sourceType === 'twice_daily') return mergeTwiceDaily(received)
    return mergeHourly(received, timeZone)
  }

  private _unsubscribe(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.subscribedKey = null
    this.failedEntityState = null
  }
}

export default AbstractForecastSection
