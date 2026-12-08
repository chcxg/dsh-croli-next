/**
 * 设备私钥：Windows 凭据管理器 → PKCS#8 DER → ECDSA P-256 密钥对 + device_id。
 *
 * 为什么这么绕：Node 没有读 Windows 凭据管理器的原生 API，只能借 PowerShell
 * 内联一段 C# 调 advapi32 的 CredRead。一次握手约 0.9 秒，所以成功结果必须进程内 memo；
 * 失败**不** memo（用户重开官方客户端后下一次就能读到）。
 *
 * 私钥只在内存里，绝不落盘（官方客户端才是设备注册方）。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { DEVICE_CREDENTIAL_TARGET, TIMEOUTS } from '../core/constants.mjs'
import { CredentialError } from '../core/errors.mjs'

const execFileAsync = promisify(execFile)

/**
 * 内联 C#：声明 CREDENTIAL 结构并调 CredRead/CredFree。
 * Blob 是 UTF-16LE 的字符串，按字节数 / 2 取字符数。
 */
const CRED_READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;

public static class CroliCredReader
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public long LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void CredFree(IntPtr credentialPtr);

    public static string Read(string target)
    {
        IntPtr ptr;
        if (!CredRead(target, 1, 0, out ptr)) return string.Empty;
        try
        {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
            if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return string.Empty;
            return Marshal.PtrToStringUni(cred.CredentialBlob, (int)(cred.CredentialBlobSize / 2));
        }
        finally
        {
            CredFree(ptr);
        }
    }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
[CroliCredReader]::Read('${DEVICE_CREDENTIAL_TARGET}')
`

/** @type {{privateKey: import('node:crypto').KeyObject, deviceId: string} | null} */
let memo = null

/**
 * 读原始 base64（不做 memo，失败也不缓存）。
 * @returns {Promise<string>}
 */
async function readRawKey() {
  const fromEnv = typeof process.env.CROLI_DEVICE_KEY_PKCS8_B64 === 'string'
    ? process.env.CROLI_DEVICE_KEY_PKCS8_B64.trim()
    : ''
  if (fromEnv) return fromEnv

  if (process.platform !== 'win32') {
    throw new CredentialError('device_key_missing', '只有 Windows 能从本机凭据管理器读设备私钥；其他平台请设置 CROLI_DEVICE_KEY_PKCS8_B64', {
      needsUserAction: true,
    })
  }

  let stdout = ''
  try {
    const result = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', CRED_READ_SCRIPT],
      {
        timeout: TIMEOUTS.deviceKey,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 256 * 1024,
      },
    )
    stdout = result.stdout ?? ''
  } catch (error) {
    if (error?.killed || error?.signal === 'SIGTERM') {
      throw new CredentialError('device_key_timeout', '读取设备凭据超时（PowerShell 握手失败）', { cause: error })
    }
    throw new CredentialError('device_key_read_failed', `读取设备凭据失败：${error?.message ?? error}`, { cause: error })
  }

  const text = String(stdout).trim()
  // PKCS#8 DER 的 base64 以 "M" 开头；不是就当没有凭据
  if (!text || !text.startsWith('M')) return ''
  return text
}

/**
 * 拿设备密钥对（memo）。
 * @returns {Promise<{privateKey: import('node:crypto').KeyObject, deviceId: string}>}
 */
export async function loadDeviceKey() {
  if (memo) return memo
  const raw = await readRawKey()
  if (!raw) {
    throw new CredentialError(
      'device_key_missing',
      '本机没有设备凭据（Windows 凭据管理器里找不到 secret:free-device-key.croli）。请先打开 Croli 官方客户端并登录一次，让它注册本设备。',
      { needsUserAction: true },
    )
  }

  let privateKey
  try {
    privateKey = createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' })
  } catch (error) {
    throw new CredentialError(
      'device_key_corrupt',
      '本机设备凭据无法解析（不是有效的 P-256 PKCS#8 私钥）。请重新打开 Croli 客户端并登录一次以重新注册设备；这不是账号或网关 Key 失效。',
      { cause: error, needsUserAction: true },
    )
  }

  const deviceId = deviceIdOf(createPublicKey(privateKey))
  memo = { privateKey, deviceId }
  return memo
}

/**
 * device_id = hex(sha256(0x04 || X || Y))，即未压缩公钥点的 SHA-256。
 * @param {import('node:crypto').KeyObject} publicKey
 */
export function deviceIdOf(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' })
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  return createHash('sha256').update(Buffer.concat([Buffer.from([0x04]), x, y])).digest('hex')
}

/** 测试/诊断用：清掉 memo。 */
export function resetDeviceKeyMemo() {
  memo = null
}
