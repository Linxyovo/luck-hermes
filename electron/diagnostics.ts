import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Run } from '../shared/types'

export type RedactContext = {
  storeName?: string
  regionKeywords?: string
  paths?: string[]
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redact(input: string, ctx?: RedactContext) {
  let text = input
  if (ctx) {
    const literalPaths = (ctx.paths ?? [])
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter((p) => p.length >= 3)
      .sort((a, b) => b.length - a.length)
    for (const p of literalPaths) {
      text = text.replace(new RegExp(escapeRegExp(p), 'gi'), '[redacted-path]')
    }
    const storeTerms = new Set<string>()
    if (typeof ctx.storeName === 'string' && ctx.storeName.trim().length >= 2) {
      storeTerms.add(ctx.storeName.trim())
    }
    if (typeof ctx.regionKeywords === 'string') {
      for (const kw of ctx.regionKeywords.split(/[,，、;；]/)) {
        const clean = kw.trim()
        if (clean.length >= 2) storeTerms.add(clean)
      }
    }
    for (const term of [...storeTerms].sort((a, b) => b.length - a.length)) {
      text = text.replace(new RegExp(escapeRegExp(term), 'gi'), '[redacted-store]')
    }
  }
  return text
    .replace(/\x1b\[[\d;]*m/g, '')
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      '[密钥已隐藏]',
    )
    .replace(/https?:\/\/[^\s"')]+/gi, '[链接]')
    .replace(
      /(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^"\r\n]*?[\\/]([^\\/"\s]+\.py)\b/gi,
      '[路径]/$1',
    )
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|tmp)\/)[^"\r\n]+/gi, '[路径]')
    .replace(
      /(?:authorization|cookie|bearer|basic |pass(?:word|wd)?|pwd|api[-_ ]?key|token|secret|session|credential|密码|口令|密钥|账号|用户名|user(?:name)?\b).*$/gim,
      '[凭据已隐藏]',
    )
    .replace(/[\w.+-]+@[\w.-]+\.\w+|[\w-]{24,}|\b\d{7,}\b/g, '[隐藏]')
    .replace(/^.*(?:金额|营业额|销售额|流水|账目|元\/|[¥￥]).*$/gm, '[业务数据已隐藏]')
    .replace(/[\x60]{3,}/g, "'''")
}

export function report(run: Run, error: string, ctx?: RedactContext) {
  return redact(
    [
      '# Luck Hermes · Agent 故障诊断',
      '',
      '执行时间 ' + new Date(run.at!).toISOString(),
      '卡点步骤 ' + run.step,
      '退出码 ' + (run.code ?? '未取得'),
      '平台 ' + process.platform + ' / ' + process.arch,
      '',
      '## 前置体检',
      ...run.checks.map((c) => '- ' + c.name + ' · ' + (c.ok ? '通过' : c.detail)),
      '',
      '## 错误堆栈',
      '~~~text',
      error || '无 stderr，请查看体检结果。',
      '~~~',
      '',
      '已过滤常见凭据和路径。转交前请复核第三方错误文本。',
    ].join('\n'),
    ctx,
  )
}

export function writeReport(dir: string, run: Run, error: string, ctx?: RedactContext) {
  const file = join(dir, 'Hermes-diagnostic-' + Date.now() + '.md')
  writeFileSync(file, report(run, error, ctx), { flag: 'wx', mode: 0o600 })
  return file
}
