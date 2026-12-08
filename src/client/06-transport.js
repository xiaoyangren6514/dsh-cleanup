    // ------------------------------------------------------------------- HTTP

    /**
     * One deadline-guarded abort signal for a single `request` call (SPEC §8, 0.6.3 H).
     *
     * One manual `AbortController` + `setTimeout`, never `AbortSignal.timeout`/`any`: the timer
     * handle and the forwarded listener have to be released deterministically when the call
     * settles, or a page that keeps opening reviews leaks a timer per request. `dispose()` clears
     * both; `didTimeout()` keeps the "our deadline fired" signal distinct from a caller abort.
     * @param {AbortSignal | undefined} signal - caller's abort signal (supersede/unmount).
     * @param {number} timeoutMs - deadline in milliseconds.
     * @returns {{ signal: AbortSignal, didTimeout: () => boolean, dispose: () => void }}
     */
    function requestTimeoutGuard(signal, timeoutMs) {
      const controller = new AbortController()
      let timedOut = false
      let forward = null
      const timer = setTimeout(function () {
        timedOut = true
        try { controller.abort() } catch (error) { /* abort is best effort */ }
      }, timeoutMs)
      // Node keeps a pending deadline from holding the process open; browsers have no `unref`.
      if (timer && typeof timer.unref === 'function') timer.unref()
      if (signal) {
        if (signal.aborted === true) {
          try { controller.abort() } catch (error) { /* ignore */ }
        } else if (typeof signal.addEventListener === 'function') {
          forward = function () {
            try { controller.abort() } catch (error) { /* ignore */ }
          }
          signal.addEventListener('abort', forward)
        }
      }
      return {
        signal: controller.signal,
        didTimeout: function () { return timedOut },
        dispose: function () {
          clearTimeout(timer)
          if (forward !== null && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', forward)
          }
        },
      }
    }

    /**
     * POST JSON and normalize every inability to read the envelope into a
     * transport value (SPEC §8: non-JSON body, network failure, deadline expiry and
     * `{ok:false}` are distinct failures). A caller abort is re-thrown untouched; our own
     * deadline is reported as `{ transport: 'timeout' }` so the UI can offer a retry instead of
     * trusting a result that may never arrive. The deadline guard is always disposed in `finally`.
     * @param {string} path - document-relative API path.
     * @param {object} payload - request body.
     * @param {AbortSignal} [signal] - caller's abort signal.
     * @param {number} [timeoutMs] - deadline; one of the module-level REQUEST/PLAN/LONG values.
     */
    async function request(path, payload, signal, timeoutMs) {
      if (typeof fetch !== 'function') return { transport: 'network' }
      const deadline = typeof timeoutMs === 'number' && isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : REQUEST_TIMEOUT_MS
      const guard = requestTimeoutGuard(signal, deadline)
      try {
        let response
        try {
          response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload === undefined ? {} : payload),
            signal: guard.signal,
          })
        } catch (error) {
          if (guard.didTimeout()) return { transport: 'timeout' }
          if (isAbortError(error)) throw error
          return { transport: 'network' }
        }
        if (path === ROUTE.trashPurgeReview && response.status === 404) return { transport: 'purgeReviewUnavailable' }
        let body
        try {
          body = await response.json()
        } catch (error) {
          if (guard.didTimeout()) return { transport: 'timeout' }
          if (isAbortError(error)) throw error
          return { transport: 'badResponse' }
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
          return { transport: 'badResponse' }
        }
        return body
      } finally {
        guard.dispose()
      }
    }

    function toApiError(envelope) {
      if (envelope && envelope.transport) return { transport: envelope.transport }
      const error = envelope && envelope.error && typeof envelope.error === 'object' ? envelope.error : {}
      const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details)
        ? error.details
        : null
      return {
        code: typeof error.code === 'string' ? error.code : null,
        message: typeof error.message === 'string' ? error.message : '',
        details: details,
      }
    }

    /** Localize a code, falling back to the Host message only for unknown codes. */
    function localizedCode(t, prefix, code, fallbackMessage) {
      if (typeof code === 'string' && code !== '') {
        const key = prefix + '.' + code
        if (hasKey(key)) return t(key)
      }
      if (typeof fallbackMessage === 'string' && fallbackMessage !== '') return fallbackMessage
      return t('error.unknown')
    }

    /**
     * Localize one plan warning. Count-bearing warnings (a `{count}` placeholder in the
     * dictionary) take the number from the payload when present, else from the Host
     * message's first integer (the Host messages carry exactly one count); when no
     * number is available the Host message is shown rather than a literal placeholder.
     */
    function warningText(t, warning) {
      const code = warning && typeof warning.code === 'string' ? warning.code : ''
      const message = warning && typeof warning.message === 'string' ? warning.message : ''
      if (code === '') return message !== '' ? message : t('error.unknown')
      const key = 'warn.' + code
      if (!hasKey(key)) return localizedCode(t, 'warn', code, message)
      const template = en[key]
      if (typeof template !== 'string' || template.indexOf('{count}') === -1) return t(key)
      let count = null
      if (warning && typeof warning.count === 'number' && isFinite(warning.count)) count = warning.count
      else if (warning && warning.details && typeof warning.details.count === 'number' && isFinite(warning.details.count)) count = warning.details.count
      else if (message !== '') {
        const found = message.match(/\d[\d,]*/)
        if (found !== null) {
          const parsed = Number(found[0].split(',').join(''))
          if (isFinite(parsed)) count = parsed
        }
      }
      if (count === null) return message !== '' ? message : t(key)
      return t(key, { count: formatNumber(count) })
    }

    function apiErrorText(t, error) {
      if (!error) return t('error.unknown')
      if (error.transport === 'network') return t('error.network')
      if (error.transport === 'badResponse') return t('error.badResponse')
      if (error.transport === 'purgeReviewUnavailable') return t('error.purgeReviewUnavailable')
      // The deadline fired: the Host may still be working (a delete can complete after the client
      // gave up), so the copy asks for a refresh before the user retries.
      if (error.transport === 'timeout') return t('error.timeout')
      return localizedCode(t, 'error', error.code, error.message)
    }

    function apiErrorCode(error) {
      if (!error || error.transport) return null
      return typeof error.code === 'string' && error.code !== '' ? error.code : null
    }
