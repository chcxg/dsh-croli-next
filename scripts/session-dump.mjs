/**
 * 会话日志只读工具：把 DSH 的 zstd 帧格式 session.v4.jsonl.zstd 解成纯文本。
 *
 * DSH 的会话文件是多帧 zstd（每次追加一帧），`zstdDecompressSync` 只吃第一帧，
 * 所以按 magic `28 B5 2F FD` 切开逐帧解。
 *
 * 用法：
 *   node scripts/session-dump.mjs <session.v4.jsonl.zstd> [输出文件]
 *   node scripts/session-dump.mjs <path> --tail 40      # 只打印最后 40 条
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** @param {Buffer} raw */
export function decodeZstdFrames(raw) {
  /** @type {number[]} */
  const starts = []
  for (let i = 0; i + 4 <= raw.length; i += 1) {
    if (raw[i] === MAGIC[0] && raw[i + 1] === MAGIC[1] && raw[i + 2] === MAGIC[2] && raw[i + 3] === MAGIC[3]) {
      // 只在帧边界认 magic：跳过帧内容里的偶然命中由解压异常兜底重试
      starts.push(i)
    }
  }
  const chunks = []
  const boundaries = starts.length > 0 ? starts : [0]
  for (let index = 0; index < boundaries.length; index += 1) {
    const from = boundaries[index]
    const to = boundaries[index + 1] ?? raw.length
    try {
      chunks.push(zstdDecompressSync(raw.subarray(from, to)))
    } catch {
      // 分片猜错边界：退回到单帧整体解压
      try {
        chunks.push(zstdDecompressSync(raw.subarray(from)))
      } catch {
        // 解不了就跳过这一片
      }
    }
  }
  if (chunks.length === 0) chunks.push(zstdDecompressSync(raw))
  return Buffer.concat(chunks).toString('utf8')
}

const [, , file, ...rest] = process.argv
if (!file) {
  console.error('用法：node scripts/session-dump.mjs <session.v4.jsonl.zstd> [输出文件] [--tail N]')
  process.exit(1)
}
const raw = readFileSync(file)
const text = decodeZstdFrames(raw)
const tailIndex = rest.indexOf('--tail')
const outFile = rest.find((item) => !item.startsWith('--') && !/^\d+$/.test(item))
if (tailIndex >= 0) {
  const count = Number(rest[tailIndex + 1] ?? 40)
  const lines = text.trimEnd().split('\n')
  console.log(lines.slice(-count).join('\n'))
} else if (outFile) {
  writeFileSync(outFile, text, 'utf8')
  console.log(`已写出 ${outFile}（${text.length} 字符，${text.trimEnd().split('\n').length} 行）`)
} else {
  console.log(text)
}
