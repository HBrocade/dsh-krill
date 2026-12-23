/**
 * 看板娘自定义立绘的 IndexedDB 持久化。
 *
 * 刻意不用 localStorage：base64 动图动辄几 MB，会直接撑爆配额并阻塞主线程。
 * 存 data URL 而不是 Blob URL：完整保留 GIF / WebP 动图，且直接兼容渲染层
 * 既有 CSP（`img-src 'self' data:`），不必放宽安全策略。
 */

export const MAX_CUSTOM_IMAGE_BYTES = 8 * 1024 * 1024

export const ALLOWED_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/webp',
  'image/gif',
  'image/jpeg',
  'image/avif',
])

export interface CustomMascot {
  dataUrl: string
  name: string
}

const DB_NAME = 'krill-mascot'
const STORE_NAME = 'kv'
const RECORD_KEY = 'avatar'
const DB_VERSION = 1

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('打开看板娘存储失败'))
  })
}

export async function loadCustomMascot(): Promise<CustomMascot | null> {
  try {
    const db = await openDb()
    try {
      return await new Promise<CustomMascot | null>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const req = tx.objectStore(STORE_NAME).get(RECORD_KEY)
        req.onsuccess = () => {
          const v: unknown = req.result
          if (
            typeof v === 'object'
            && v !== null
            && typeof (v as Record<string, unknown>)['dataUrl'] === 'string'
            && typeof (v as Record<string, unknown>)['name'] === 'string'
          ) {
            resolve({
              dataUrl: (v as Record<string, unknown>)['dataUrl'] as string,
              name: (v as Record<string, unknown>)['name'] as string,
            })
          } else {
            resolve(null)
          }
        }
        req.onerror = () => resolve(null)
      })
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export async function saveCustomMascot(item: CustomMascot): Promise<void> {
  try {
    const db = await openDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put(item, RECORD_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('保存看板娘图片失败'))
        tx.onabort = () => reject(tx.error ?? new Error('保存看板娘图片已中止'))
      })
    } finally {
      db.close()
    }
  } catch {
    // 存储异常时温和降级，不影响当前会话内展示
  }
}

export async function clearCustomMascot(): Promise<void> {
  try {
    const db = await openDb()
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).delete(RECORD_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      })
    } finally {
      db.close()
    }
  } catch {
    // 清理失败时不阻塞切回默认立绘
  }
}
