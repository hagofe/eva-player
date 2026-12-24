import type {EvaIndexedDbStorageOptions, EvaStorageAdapter} from './types'

export type {EvaIndexedDbStorageOptions, EvaStorageAdapter} from './types'

interface IdbRow {
  key: string
  value: ArrayBuffer | Blob
  bytes: number
  accessedAt: number
  createdAt: number
}

const reqP = <T>(r: IDBRequest<T>) =>
  new Promise<T>((res, rej) => {
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })

export function createIndexedDbStorage(
  options: EvaIndexedDbStorageOptions & {readonly ttlMs?: number} = {},
): EvaStorageAdapter {
  const dbName = options.dbName ?? 'eva-player-cache'
  const storeName = options.storeName ?? 'assets'
  const maxEntries = Math.max(1, options.maxEntries ?? 16)
  const maxBytes = Math.max(1, options.maxBytes ?? 32 * 1024 * 1024)
  const ttlMs = options.ttlMs ?? 0
  let dbP: Promise<IDBDatabase | null> | null = null

  const openDb = () => {
    if (typeof indexedDB === 'undefined' || !indexedDB.open) return Promise.resolve(null)
    if (!dbP) {
      dbP = new Promise<IDBDatabase | null>(res => {
        try {
          const r = indexedDB.open(dbName, 1)
          r.onupgradeneeded = () => {
            if (!r.result.objectStoreNames.contains(storeName)) r.result.createObjectStore(storeName, {keyPath: 'key'})
          }
          r.onsuccess = () => res(r.result)
          r.onerror = () => {
            dbP = null
            res(null)
          }
        } catch {
          dbP = null
          res(null)
        }
      })
    }
    return dbP
  }

  const withStore = async <T>(fn: (s: IDBObjectStore) => Promise<T>, fb: T): Promise<T> => {
    const db = await openDb()
    if (!db) return fb
    try {
      return await fn(db.transaction(storeName, 'readwrite').objectStore(storeName))
    } catch {
      return fb
    }
  }

  return {
    get: key =>
      withStore(async s => {
        const rec = (await reqP(s.get(key))) as IdbRow | undefined
        if (!rec) return null
        const now = Date.now()
        if (ttlMs > 0 && now - rec.createdAt > ttlMs) {
          await reqP(s.delete(key))
          return null
        }
        rec.accessedAt = now
        await reqP(s.put(rec))
        return rec.value
      }, null),
    set: (key, value) => {
      const bytes = value instanceof Blob ? value.size : value.byteLength
      if (bytes > maxBytes) return Promise.resolve()
      return withStore(async s => {
        const now = Date.now()
        await reqP(s.put({key, value, bytes, accessedAt: now, createdAt: now} satisfies IdbRow))
        const all = (await reqP(s.getAll())) as IdbRow[]
        let total = all.reduce((n, r) => n + r.bytes, 0),
          count = all.length
        if (count > maxEntries || total > maxBytes) {
          all.sort((a, b) => a.accessedAt - b.accessedAt)
          for (const r of all) {
            if (count <= maxEntries && total <= maxBytes) break
            if (r.key === key) continue
            await reqP(s.delete(r.key))
            count -= 1
            total -= r.bytes
          }
        }
      }, undefined)
    },
    delete: key =>
      withStore(async s => {
        await reqP(s.delete(key))
      }, undefined),
    clear: () =>
      withStore(async s => {
        await reqP(s.clear())
      }, undefined),
  }
}
