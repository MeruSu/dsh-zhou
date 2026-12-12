import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

/** Read JSON; a missing or unreadable/unparsable file yields `fallback`. */
export function readJsonFile(file, fallback = null) {
  try {
    const text = readFileSync(file, 'utf8')
    if (text.trim() === '') return fallback
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** Write JSON through a temp file + rename so a crash never leaves a half file. */
export function writeJsonAtomic(file, value, { indent = 2 } = {}) {
  ensureDir(dirname(file))
  const text = JSON.stringify(value, null, indent) + '\n'
  const tmp = join(dirname(file), `.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
  writeFileSync(tmp, text, 'utf8')
  try {
    renameSync(tmp, file)
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EEXIST')) {
      copyFileSync(tmp, file)
      try { unlinkSync(tmp) } catch { /* best effort */ }
      return
    }
    try { unlinkSync(tmp) } catch { /* best effort */ }
    throw error
  }
}

export function exists(file) {
  return existsSync(file)
}
