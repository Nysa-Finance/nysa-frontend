// @ts-nocheck
// A page the server doesn't know still renders, but with a 404 status: search engines drop it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')
const known = read('./main.ts').match(/const APP_ROUTES = new Set\(\[([\s\S]*?)\n\]\)/)[1]
const pages = [...read('../src/main.ts').matchAll(/path: '(\/[\w-]*)'/g)].map((m) => m[1])

assert.ok(pages.includes('/earn') && pages.includes('/sentry'))
assert.deepEqual(
  pages.filter((path) => !known.includes(`'${path}'`)),
  [],
)
