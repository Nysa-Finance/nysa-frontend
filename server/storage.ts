// Writes are atomic (temp file + rename), so readers never see a half-written file.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const DIR = process.env.DATA_DIR || 'data'
export const POINTS = 'farm-points/points_state.csv'
export const HISTORY = 'market-history/history.json'
export const INDEX = 'market-history/index-v4.json' // v4: + vault updates and depositors, update `source` (full re-index)
export const SANCTIONS = 'sanctions/ofac-addresses.json'

export async function read(path: string) {
  try {
    return await readFile(join(DIR, path), 'utf8')
  } catch (e: any) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}

export async function write(path: string, body: string) {
  const file = join(DIR, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(`${file}.tmp`, body)
  await rename(`${file}.tmp`, file)
}
