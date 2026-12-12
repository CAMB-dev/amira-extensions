/** A swarm's own spend: known member costs and tokens, with an unknown cost making the total partial. */
export interface SwarmSpend {
  cost?: number
  costPartial: boolean
  tokens?: number
}

const known = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n >= 0

/** Sum the members' known costs and tokens; a known cost with another unknown is partial. */
export function swarmSpend(members: { cost?: number; tokens?: number }[]): SwarmSpend {
  let cost: number | undefined
  let tokens: number | undefined
  let costPartial = false
  for (const m of members) {
    if (known(m.cost)) cost = (cost ?? 0) + m.cost
    if (known(m.tokens)) tokens = (tokens ?? 0) + m.tokens
  }
  if (cost !== undefined && members.some((m) => !known(m.cost))) costPartial = true
  return { ...(cost !== undefined ? { cost } : {}), costPartial, ...(tokens !== undefined ? { tokens } : {}) }
}

// Round into the next unit instead of showing 1000k (999_999 would round to 1000k).
const tokenCount = (n: number) => {
  if (n < 1000) return `${n}`
  if (n < 999_500) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** "$0.42 · 1.3M tokens", "≥$0.42 · ..." when partial, "cost unknown · 12k tokens", or "" when nothing is known. */
export function spendText(spend: SwarmSpend): string {
  const parts: string[] = []
  if (known(spend.cost)) parts.push(`${spend.costPartial ? "≥" : ""}$${spend.cost.toFixed(2)}`)
  else if (known(spend.tokens)) parts.push("cost unknown")
  if (known(spend.tokens)) parts.push(`${tokenCount(spend.tokens)} tokens`)
  return parts.join(" · ")
}
