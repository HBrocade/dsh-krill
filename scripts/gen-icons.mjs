#!/usr/bin/env node
/**
 * 应用图标全套生成。
 *
 * 源：
 *   build/icon-source.png  1024×1024 精雕主图（玻璃拟态黑曜石鲸 + 琥珀流光）
 *   build/whale.png        与主图轮廓一致的透明底纯黑剪影（用于托盘 template 图）
 *
 * 产物：
 *   build/icon.png                   1024×1024 透明外圆角 squircle 主图
 *   build/icon.icns                  macOS 应用图标
 *   build/trayTemplate.png           托盘单色图（+@2x）
 *   build/brand.png                  侧栏品牌标（+@2x）
 *   src/renderer/assets/brand.png    渲染层直接 import 的侧栏品牌标
 *   build/icon.iconset/              中间产物，.gitignore 掉
 */
import sharp from 'sharp'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = join(root, 'build')
const iconset = join(buildDir, 'icon.iconset')
const iconSrc = join(buildDir, 'icon-source.png')
const whaleSrc = join(buildDir, 'whale.png')

const SZ = 1024
// 比 229 略收 3px，彻底切净原图外缘极细暗边，同时完整保留玻璃流光高光边
const RADIUS = 232

const mask = Buffer.from(
  `<svg width="${SZ}" height="${SZ}" xmlns="http://www.w3.org/2000/svg">
     <rect width="${SZ}" height="${SZ}" rx="${RADIUS}" fill="#fff"/>
   </svg>`,
)

const master = await sharp(iconSrc)
  .resize(SZ, SZ, { kernel: 'lanczos3' })
  .ensureAlpha()
  .composite([{ input: mask, blend: 'dest-in' }])
  .png()
  .toBuffer()

await sharp(master).toFile(join(buildDir, 'icon.png'))
console.log('[icons] build/icon.png (1024)')

const png = (size) => sharp(master).resize(size, size, { kernel: 'lanczos3' }).png({ compressionLevel: 9 })

rmSync(iconset, { recursive: true, force: true })
mkdirSync(iconset, { recursive: true })
for (const s of [16, 32, 128, 256, 512]) {
  await png(s).toFile(join(iconset, `icon_${s}x${s}.png`))
  await png(s * 2).toFile(join(iconset, `icon_${s}x${s}@2x.png`))
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(buildDir, 'icon.icns')], { stdio: 'inherit' })
console.log('[icons] build/icon.icns')

/**
 * 托盘 template 图：纯黑剪影 + alpha，macOS 按菜单栏明暗自动反色。
 * 按宽度定尺寸（22pt 宽），避免宽扁图形在菜单栏里过于宽大。
 */
const silhouette = async (width) => {
  const a = await sharp(whaleSrc).resize(width, null, { fit: 'inside' }).ensureAlpha()
    .extractChannel('alpha').toBuffer()
  const meta = await sharp(a).metadata()
  return sharp({ create: { width: meta.width, height: meta.height, channels: 3, background: '#000' } })
    .joinChannel(a).png()
}
await (await silhouette(22)).toFile(join(buildDir, 'trayTemplate.png'))
await (await silhouette(44)).toFile(join(buildDir, 'trayTemplate@2x.png'))
console.log('[icons] build/trayTemplate.png (+@2x)')

// 侧栏品牌标：同步到 build/ 与 src/renderer/assets/，保持 Dock 与侧栏一致
await sharp(master).resize(60, 60, { kernel: 'lanczos3' }).png().toFile(join(buildDir, 'brand.png'))
await sharp(master).resize(120, 120, { kernel: 'lanczos3' }).png().toFile(join(buildDir, 'brand@2x.png'))
const rendererBrand = join(root, 'src', 'renderer', 'assets', 'brand.png')
mkdirSync(join(root, 'src', 'renderer', 'assets'), { recursive: true })
await sharp(master).resize(120, 120, { kernel: 'lanczos3' }).png().toFile(rendererBrand)
console.log('[icons] build/brand.png (+@2x) & src/renderer/assets/brand.png')
console.log('[icons] 完成')
