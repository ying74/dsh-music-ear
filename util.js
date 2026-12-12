/** Small numeric/format helpers shared by the Host half. */

export function finite(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function clamp01(value) {
  return Math.min(1, Math.max(0, value))
}

export function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

export function mean(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export function round(value, digits = 0) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function formatClock(ms) {
  const total = Math.max(0, Math.round(finite(ms) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = String(total % 60).padStart(2, '0')
  return `${minutes}:${seconds}`
}

export function formatSeconds(seconds) {
  return formatClock(finite(seconds) * 1000)
}

/**
 * Drop undefined members and non-finite numbers.
 *
 * Tool results go through a lossless-JSON check, and `{artist: undefined}` or a
 * NaN from an empty average is not JSON — it must be absent or null instead.
 */
export function toJson(value) {
  // null is valid JSON and tools use it for "not estimated"; only undefined is
  // dropped (undefined is what makes the tool executor reject the result).
  if (value === undefined) return undefined
  if (value === null) return null
  if (Array.isArray(value)) {
    const list = []
    for (const entry of value) {
      const converted = toJson(entry)
      if (converted !== undefined) list.push(converted)
    }
    return list
  }
  if (typeof value === 'object') {
    const output = {}
    for (const [key, entry] of Object.entries(value)) {
      const converted = toJson(entry)
      if (converted !== undefined) output[key] = converted
    }
    return output
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  return undefined
}
