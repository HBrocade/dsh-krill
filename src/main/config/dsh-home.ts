/**
 * dsh 家目录解析与通用文件安全助手。
 *
 * 刻意不 import `electron`，供主进程各模块与纯 Node 脚本复用，避免循环依赖。
 */
import { randomBytes } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** dsh 家目录。`DSH_HOME` 优先 —— 与 dsh 自己的解析顺序保持一致。 */
export function dshHome(): string {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/**
 * 原子写文件：先写同目录临时文件再 rename，避免中断留下半截配置。
 * 若目标是符号链接，则先解析真实路径再替换，避免破坏软链本身。
 */
export function writeFileAtomic(
  filePath: string,
  content: string,
  options?: { mode?: number },
): void {
  let target = filePath
  let existed = false
  try {
    const lst = lstatSync(filePath)
    existed = true
    if (lst.isSymbolicLink()) {
      try { target = realpathSync(filePath) } catch { /* 悬空软链时维持原路径 */ }
    }
  } catch {
    existed = false
  }

  let mode = options?.mode
  if (mode === undefined && existed) {
    try { mode = statSync(target).mode & 0o777 } catch { /* 忽略 */ }
  }

  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * 写入前备份并按份数保留，避免 `.bak-*` 无限堆积。
 * @returns 备份文件路径；原文件不存在返回 null。
 */
export function backupWithRetention(filePath: string, prefix: string, keep = 5): string | null {
  if (!existsSync(filePath)) return null
  const backupPath = `${filePath}.${prefix}-${String(Date.now())}`
  copyFileSync(filePath, backupPath)
  try {
    const dir = dirname(filePath)
    const matchPrefix = `${basename(filePath)}.${prefix}-`
    const existing = readdirSync(dir)
      .filter((name) => name.startsWith(matchPrefix))
      .sort((a, b) => b.localeCompare(a))
    for (const stale of existing.slice(Math.max(1, keep))) {
      try { rmSync(join(dir, stale), { force: true }) } catch { /* 清理失败不影响主流程 */ }
    }
  } catch { /* 目录扫描失败不影响本次备份 */ }
  return backupPath
}

const PKG_SEG = /^[A-Za-z0-9._-]+$/

/**
 * 校验 npm 包名：仅允许合法 unscoped 或 `@scope/pkg`，禁止路径穿越字符。
 */
export function isValidPackageName(name: string): boolean {
  if (name === '' || name.includes('\\') || /[\s\u0000-\u001f\u007f]/.test(name)) return false
  const parts = name.split('/')
  if (parts.length !== 1 && parts.length !== 2) return false
  if (parts.length === 2) {
    const scope = parts[0]!
    if (!scope.startsWith('@') || scope.length < 2) return false
    const scopeBody = scope.slice(1)
    if (scopeBody === '.' || scopeBody === '..' || scopeBody.includes('..') || !PKG_SEG.test(scopeBody)) {
      return false
    }
    const pkg = parts[1]!
    return pkg !== '' && pkg !== '.' && pkg !== '..' && !pkg.includes('..') && PKG_SEG.test(pkg)
  }
  const single = parts[0]!
  return single !== '' && single !== '.' && single !== '..' && !single.includes('..') && PKG_SEG.test(single)
}

/**
 * 断言目标路径严格位于 `rootDir` 内部（不能等于根目录自身，也不能越界）。
 */
export function assertInside(rootDir: string, targetPath: string, label: string): string {
  const root = resolve(rootDir)
  const target = resolve(targetPath)
  const rel = relative(root, target)
  if (rel === '' || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} 越界：${targetPath}`)
  }
  return target
}
