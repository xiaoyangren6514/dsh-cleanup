    function hasKey(key) {
      return Object.prototype.hasOwnProperty.call(en, key)
    }

    // ---------------------------------------------------------------- format

    const numberFormat0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
    const numberFormat1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

    function formatNumber(value) {
      const numeric = typeof value === 'number' && isFinite(value) ? value : 0
      return numberFormat0.format(numeric)
    }

    /** KB/MB/GB thresholds with locale-aware grouping (SPEC §11). */
    function formatBytes(value) {
      const bytes = typeof value === 'number' && isFinite(value) && value > 0 ? value : 0
      if (bytes < 1024) return numberFormat0.format(bytes) + ' B'
      const units = ['KB', 'MB', 'GB', 'TB', 'PB']
      let scaled = bytes / 1024
      let index = 0
      while (scaled >= 1024 && index < units.length - 1) {
        scaled = scaled / 1024
        index += 1
      }
      const formatter = scaled < 10 ? numberFormat1 : numberFormat0
      return formatter.format(scaled) + ' ' + units[index]
    }

    /**
     * Compact token count for the usage column (`12.3k`, `1.2M`). Kept separate from
     * `formatBytes` because tokens are counts, not storage sizes.
     */
    function formatCompactTokens(value) {
      const tokens = typeof value === 'number' && isFinite(value) && value > 0 ? value : 0
      if (tokens < USAGE_COMPACT_STEP) return numberFormat0.format(tokens)
      const units = ['k', 'M', 'G', 'T']
      let scaled = tokens / USAGE_COMPACT_STEP
      let index = 0
      while (scaled >= USAGE_COMPACT_STEP && index < units.length - 1) {
        scaled = scaled / USAGE_COMPACT_STEP
        index += 1
      }
      const formatter = scaled < 10 ? numberFormat1 : numberFormat0
      return formatter.format(scaled) + units[index]
    }

    /** Whole-percent label for the cache-hit column (`87%`), or null when unknowable. */
    function formatUsagePercent(rate) {
      if (typeof rate !== 'number' || !isFinite(rate) || rate < 0 || rate > 1) return null
      return USAGE_PERCENT_FORMAT.format(Math.round(rate * 100)) + '%'
    }

    function formatTime(milliseconds) {
      if (typeof milliseconds !== 'number' || !isFinite(milliseconds) || milliseconds <= 0) return ''
      try {
        return timeFormat.format(new Date(milliseconds))
      } catch (error) {
        return ''
      }
    }
    // ---------------------------------------------------------- locale plurals

    /**
     * Active UI locale id, refreshed by `registerLocale` from the shared locale runtime.
     * Module-level on purpose: the copy layer (`plural`) and the bound translator are
     * shared by every mount of this plugin in one page.
     */
    let activeLocaleId = null
    /** One `Intl.PluralRules` per locale id; a language-pack registration needs no new code. */
    const pluralRulesCache = new Map()
    /**
     * The dictionaries actually registered with the locale runtime this load
     * (baseline zh/en plus EXTRA_LOCALE_DICTIONARIES). Kept module-level so the
     * variant lookup can see a language pack's extra plural keys (`_few`/`_many`),
     * which never exist in the English baseline.
     */
    let registeredDictionarySet = null

    /** @returns {Intl.PluralRules | null} rules for one locale id (cached, never throws). */
    function pluralRulesFor(localeId) {
      const id = typeof localeId === 'string' && localeId !== '' ? localeId : 'en'
      if (pluralRulesCache.has(id)) return pluralRulesCache.get(id)
      let rules = null
      try {
        rules = typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function'
          ? new Intl.PluralRules(id)
          : null
      } catch (error) {
        try {
          rules = typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function'
            ? new Intl.PluralRules('en')
            : null
        } catch (ignored) {
          rules = null
        }
      }
      pluralRulesCache.set(id, rules)
      return rules
    }

    /** The dictionary for one locale id in this load, else the English baseline. */
    function dictionaryFor(localeId) {
      const set = registeredDictionarySet
      if (!set) return en
      if (typeof localeId === 'string' && localeId !== '' && set[localeId] && typeof set[localeId] === 'object') {
        return set[localeId]
      }
      return set.en && typeof set.en === 'object' ? set.en : en
    }

    /**
     * Variant existence for the plural fallback chain. The active language's own
     * dictionary wins (a language pack may add `_few`/`_many`), then the English
     * baseline, which is the locale runtime's final fallback for every language.
     */
    function hasPluralVariant(key) {
      const active = dictionaryFor(activeLocaleId)
      if (active && Object.prototype.hasOwnProperty.call(active, key)) return true
      const set = registeredDictionarySet
      if (set && set.en && Object.prototype.hasOwnProperty.call(set.en, key)) return true
      return hasKey(key)
    }

    /** Pick `active` out of a locale snapshot, when it carries one. */
    function readLocaleIdFromSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return null
      const active = snapshot.active
      return typeof active === 'string' && active !== '' ? active : null
    }

    /** Read the current locale id from the shared locale runtime (all access guarded). */
    function readActiveLocaleId(locale) {
      if (!locale) return null
      try {
        if (typeof locale.getLocale === 'function') {
          const id = readLocaleIdFromSnapshot(locale.getLocale())
          if (id !== null) return id
        }
        if (typeof locale.getSnapshot === 'function') {
          const id = readLocaleIdFromSnapshot(locale.getSnapshot())
          if (id !== null) return id
        }
      } catch (error) {
        /* an unreadable locale runtime keeps the previous id (default `en` rules) */
      }
      return null
    }

    function setActiveLocaleId(value) {
      if (typeof value !== 'string' || value === '') return
      activeLocaleId = value
    }

    /**
     * Plural category for a count in the ACTIVE locale. A language pack that activates
     * `ru` (one/few/many/other) or `ja` (other only) is picked up without client changes;
     * zh/en output is unchanged because their baseline rules map to the same variants.
     */
    function pluralCategoryFor(count) {
      const value = typeof count === 'number' && isFinite(count) ? count : 0
      const rules = pluralRulesFor(activeLocaleId)
      if (rules !== null) {
        try {
          const category = rules.select(value)
          if (typeof category === 'string' && category !== '') return category
        } catch (error) { /* fall through to the numeric rule */ }
      }
      return value === 1 ? 'one' : 'other'
    }

    /**
     * `plural(t, 'count.file', 3)` → `key_<category>` → `key_other` → `key_one` → bare key,
     * with `{count}` filled. Missing variants fall through, so an English-only dictionary
     * still renders for a language pack that has more plural categories.
     */
    function plural(t, key, count, params) {
      const value = typeof count === 'number' && isFinite(count) ? count : 0
      const merged = Object.assign({ count: formatNumber(value) }, params)
      const category = pluralCategoryFor(value)
      const chain = [category, 'other', 'one']
      for (let i = 0; i < chain.length; i += 1) {
        const variant = key + '_' + chain[i]
        if (hasPluralVariant(variant)) return t(variant, merged)
      }
      return t(key, merged)
    }

    function middleEllipsis(text, max) {
      const value = typeof text === 'string' ? text : ''
      if (value.length <= max) return value
      const tail = Math.ceil((max - 1) / 2)
      const headLength = max - 1 - tail
      return value.slice(0, headLength) + '…' + value.slice(value.length - tail)
    }

    function baseName(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.split(/[\\/]+/).filter(function (part) { return part.length > 0 })
      return parts.length > 0 ? parts[parts.length - 1] : ''
    }

    function shortId(id) {
      const value = typeof id === 'string' ? id : ''
      if (value.length <= 10) return value
      return value.slice(value.length - 8)
    }

    /** Turn an arbitrary target/session key into a DOM-id-safe fragment. */
    function domIdSafe(value) {
      return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '-')
    }

    function isAbortError(error) {
      if (!error) return false
      return error.name === 'AbortError' || error.code === 20 || error.code === 'ABORT_ERR'
    }

