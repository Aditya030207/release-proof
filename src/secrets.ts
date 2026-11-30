import type { Artifact } from './types.js'

const patterns = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{35,}|(?:AKIA|ASIA)[A-Z0-9]{16}|npm_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{15,}|sk_(?:live|test)_[A-Za-z0-9]{20,})\b/g,
  /(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s/@]+:[^\s/@]+@/gi,
  /(?:^|[\s,{])(?:["']?(?:[\w-]*(?:secret|token|password|api[_-]?key))["']?)\s*[:=]\s*(?:"([^"\r\n]{8,256})"|'([^'\r\n]{8,256})'|([^\s,;}\r\n]{8,256}))/gim,
]
const placeholder =
  /^(?:\$\{[^}]*\}|<[^>]*>|\$[A-Z0-9_]+|(?:example|sample|dummy|fake|placeholder|your|replace|insert|change|redacted|test|\*{3}|x{5}|0{8})(?:[_ -.].*|$))/i
const identifiable = /^[\w+/@.:=-]{8,256}$/

function identify(text: string): Set<string> {
  const secrets = new Set<string>()
  for (const [index, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const value = index < 3 ? match[0] : (match[1] ?? match[2] ?? match[3])
      if (value && (index < 3 || (identifiable.test(value) && !placeholder.test(value))))
        secrets.add(value)
    }
  }
  return secrets
}

export function secretMatches(data: Buffer): string[] {
  const maximum = 1024 * 1024
  const sampled =
    data.length > maximum ? [data.subarray(0, maximum / 2), data.subarray(-maximum / 2)] : [data]
  return [
    ...new Set(
      sampled.flatMap((part) => {
        if (part.subarray(0, 1000).includes(0)) return []
        return [...identify(part.toString('utf8'))]
      }),
    ),
  ]
}

export function sensitivePath(file: string): boolean {
  const name = file.split('/').at(-1) ?? ''
  if (/^\.env\.(?:example|sample|template|dist)$/i.test(name)) return false
  return (
    /^\.env(?:\.|$)|^(?:id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.DS_Store|credentials(?:\.[^.]+)?|secrets?\.(?:json|ya?ml|toml)|local\.settings\.json)$/i.test(
      name,
    ) ||
    /(?:\.pem|\.key|\.p12|\.pfx|\.sql(?:\.gz)?|\.sqlite3?|\.log|\.bak|\.swp|~)$/i.test(name) ||
    /(?:^|\/)(?:\.aws|\.ssh|\.idea|\.vscode)\/|(?:customer|employee|patient)[-_]?(?:data|records)\.(?:csv|json|xlsx)$/i.test(
      file,
    )
  )
}

export function createRedactor(artifact?: Artifact): (text: string) => string {
  const known = new Set<string>()
  if (artifact)
    for (const file of artifact.files.values())
      for (const value of secretMatches(file.data)) known.add(value)
  const ordered = [...known].sort((a, b) => b.length - a.length)
  return (text) => {
    let clean = text
    for (const value of new Set([...ordered, ...identify(text)]))
      clean = clean.replaceAll(value, '[REDACTED]')
    return clean.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  }
}
