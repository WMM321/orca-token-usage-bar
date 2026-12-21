// Bilingual copy helpers (ported from upstream 1.5.30, issue #607).
// The status bar and report follow Orca's UI language: English when the frame is
// English, Chinese otherwise. Number formatting is independent of language.
export const LANGS = ['zh', 'en']

/** Normalise any value to a supported language tag; unknown values fall back to Chinese. */
export function pickLang(value) {
  return value === 'en' ? 'en' : 'zh'
}

/** Choose the string for the active language. */
export function txt(lang, zh, en) {
  return lang === 'en' ? en : zh
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Local sampling time: `Dec 2, 2026 14:15:24` (en) / `2026/12/2 14:15:24` (zh). */
export function fullTime(ms, lang) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-'
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  if (lang === 'en') return `${EN_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} ${time}`
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${time}`
}
