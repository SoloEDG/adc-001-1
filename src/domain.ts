export type Shard = {
  id: string
  bytes: number
  optimizerBytes: number
  tensorHash: string
  optimizerHash: string
}

export type NodeSlot = { id: string; shards: string[]; capacity: number }
export type TopologyRole = 'source' | 'target'
export type Topology = { role: TopologyRole; nodes: NodeSlot[]; version: string }
export type PlanDirection = 'expand' | 'shrink' | 'steady'

export type NodeSummary = NodeSlot & {
  used: number
  free: number
  idle: boolean
  constrained: boolean
}

export type CapacitySummary = {
  requiredBytes: number
  availableBytes: number
  placedBytes: number
  unplacedBytes: number
  freeBytes: number
  shortfallBytes: number
  nodes: NodeSummary[]
  idleNodeIds: string[]
}

export type UnplacedShard = { shardId: string; bytes: number; reason: string }

export type Plan = {
  direction: PlanDirection
  source: Topology
  target: Topology
  placements: Record<string, string | null>
  sources: Record<string, string>
  unplaced: UnplacedShard[]
  firstUnplaced: string | null
  feasible: boolean
  retainedSourceLayout: boolean
  summary: CapacitySummary
}

export const DEFAULT_NODE_CAPACITY = 128
export const SOURCE_NODE_COUNT = 4
export const MIN_TARGET_NODES = 2
export const MAX_TARGET_NODES = 8
export const REFERENCE_SHRINK_NODES = 3
export const REFERENCE_EXPAND_NODES = 8
export const DEFAULT_CONSTRAINED_CAPACITY = 92

export const seedShards: Shard[] = [
  { id: 'S0', bytes: 18, optimizerBytes: 36, tensorHash: 'a91c', optimizerHash: '3d2e' },
  { id: 'S1', bytes: 20, optimizerBytes: 40, tensorHash: 'e20f', optimizerHash: '9b71' },
  { id: 'S2', bytes: 16, optimizerBytes: 32, tensorHash: '53b8', optimizerHash: '04cd' },
  { id: 'S3', bytes: 22, optimizerBytes: 44, tensorHash: 'c184', optimizerHash: '77a2' },
  { id: 'S4', bytes: 14, optimizerBytes: 28, tensorHash: '14da', optimizerHash: 'b6e0' },
  { id: 'S5', bytes: 18, optimizerBytes: 36, tensorHash: '7f33', optimizerHash: '2f18' },
]

export const STAGES = ['冻结训练步', '写入临时分片', '提交目标拓扑', '恢复并校验'] as const
export type StageName = (typeof STAGES)[number] | '容量校验'

export function pairBytes(shard: Shard): number {
  return shard.bytes + shard.optimizerBytes
}

export function totalCheckpointBytes(shards: Shard[] = seedShards): number {
  return shards.reduce((sum, shard) => sum + pairBytes(shard), 0)
}

export function tensorBytes(shards: Shard[] = seedShards): number {
  return shards.reduce((sum, shard) => sum + shard.bytes, 0)
}

export function optimizerBytes(shards: Shard[] = seedShards): number {
  return shards.reduce((sum, shard) => sum + shard.optimizerBytes, 0)
}

export function formatVersion(role: TopologyRole, nodes: NodeSlot[]): string {
  const prefix = role === 'source' ? 'src' : 'dst'
  return `${prefix}-${nodes.length}n[${nodes.map((node) => node.capacity).join('/')}]`
}

export function buildSourceTopology(
  shards: Shard[] = seedShards,
  count = SOURCE_NODE_COUNT,
  capacity = DEFAULT_NODE_CAPACITY,
): Topology {
  const nodes: NodeSlot[] = Array.from({ length: count }, (_, index) => ({
    id: `worker-${String(index + 1).padStart(2, '0')}`,
    shards: [],
    capacity,
  }))
  shards.forEach((shard, index) => nodes[index % count].shards.push(shard.id))
  return { role: 'source', nodes, version: formatVersion('source', nodes) }
}

export function buildTargetTopology(
  count: number,
  constrainedCapacity = DEFAULT_NODE_CAPACITY,
  constrainedNodeIndex = count - 1,
): Topology {
  const safeCount = Math.max(1, Math.floor(count))
  const safeCapacity = Math.max(0, Math.min(DEFAULT_NODE_CAPACITY, Math.floor(constrainedCapacity)))
  const safeIndex = Math.max(0, Math.min(safeCount - 1, constrainedNodeIndex))
  const nodes: NodeSlot[] = Array.from({ length: safeCount }, (_, index) => ({
    id: `target-${String(index + 1).padStart(2, '0')}`,
    shards: [],
    capacity: index === safeIndex ? safeCapacity : DEFAULT_NODE_CAPACITY,
  }))
  return { role: 'target', nodes, version: formatVersion('target', nodes) }
}

export function directionFor(sourceCount: number, targetCount: number): PlanDirection {
  if (targetCount > sourceCount) return 'expand'
  if (targetCount < sourceCount) return 'shrink'
  return 'steady'
}

export function sortShardIds(ids: string[], shards: Shard[] = seedShards): string[] {
  return [...ids].sort(
    (left, right) => shards.findIndex((shard) => shard.id === left) - shards.findIndex((shard) => shard.id === right),
  )
}

type Assignment = { nodeIndex: number } | null

function makeNodeSummaries(targetNodes: NodeSlot[]): NodeSummary[] {
  const constrainedIndex = targetNodes.length - 1
  return targetNodes.map((node, index) => ({
    ...node,
    shards: [],
    used: 0,
    free: node.capacity,
    idle: true,
    constrained: index === constrainedIndex && node.capacity < DEFAULT_NODE_CAPACITY,
  }))
}

function applyAssignments(
  shards: Shard[],
  targetNodes: NodeSlot[],
  assignments: Assignment[],
): { nodes: NodeSummary[]; placements: Record<string, string | null>; unplaced: UnplacedShard[] } {
  const nodes = makeNodeSummaries(targetNodes)
  const placements: Record<string, string | null> = {}
  const unplaced: UnplacedShard[] = []

  shards.forEach((shard, index) => {
    const assignment = assignments[index]
    if (!assignment) {
      placements[shard.id] = null
      unplaced.push({
        shardId: shard.id,
        bytes: pairBytes(shard),
        reason: `所有目标节点剩余容量均小于 ${pairBytes(shard)} GB；tensor 与 optimizer 必须成对放置`,
      })
      return
    }
    const node = nodes[assignment.nodeIndex]
    node.shards.push(shard.id)
    node.used += pairBytes(shard)
    node.free -= pairBytes(shard)
    node.idle = false
    placements[shard.id] = node.id
  })

  return { nodes, placements, unplaced }
}

// First-fit decreasing over pair bytes: deterministic and capacity-safe. Tensor and
// optimizer state move together as one indivisible unit.
function firstFitDecreasing(shards: Shard[], targetNodes: NodeSlot[]): Assignment[] {
  const nodes = makeNodeSummaries(targetNodes)
  const byId = new Map(shards.map((shard, index) => [shard.id, index]))
  const ordered = [...shards].sort(
    (left, right) => pairBytes(right) - pairBytes(left) || left.id.localeCompare(right.id),
  )
  const assignments: Assignment[] = new Array(shards.length).fill(null)

  ordered.forEach((shard) => {
    const size = pairBytes(shard)
    const index = nodes.findIndex((node) => node.free >= size)
    if (index === -1) return
    const node = nodes[index]
    node.shards.push(shard.id)
    node.used += size
    node.free -= size
    node.idle = false
    assignments[byId.get(shard.id)!] = { nodeIndex: index }
  })

  return assignments
}

// Exhaustive fallback used only when first-fit leaves shards behind. Six shards and
// at most eight nodes keeps this cheap, and it guarantees we do not report capacity
// failure when a legal packing exists.
function exactPacking(shards: Shard[], targetNodes: NodeSlot[]): Assignment[] | null {
  const nodes = makeNodeSummaries(targetNodes)
  const byId = new Map(shards.map((shard, index) => [shard.id, index]))
  const ordered = [...shards].sort(
    (left, right) => pairBytes(right) - pairBytes(left) || left.id.localeCompare(right.id),
  )
  const assignments: Assignment[] = new Array(shards.length).fill(null)
  const totalFree = nodes.reduce((sum, node) => sum + node.free, 0)
  const remaining = ordered.reduce((sum, shard) => sum + pairBytes(shard), 0)
  if (remaining > totalFree) return null

  function backtrack(position: number, freeBytes: number): boolean {
    if (position === ordered.length) return true
    const shard = ordered[position]
    const size = pairBytes(shard)
    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
      if (nodes[nodeIndex].free < size) continue
      nodes[nodeIndex].free -= size
      assignments[byId.get(shard.id)!] = { nodeIndex }
      if (backtrack(position + 1, freeBytes - size)) return true
      nodes[nodeIndex].free += size
      assignments[byId.get(shard.id)!] = null
    }
    return false
  }

  return backtrack(0, totalFree) ? assignments : null
}

export function allocateShards(
  shards: Shard[],
  targetNodes: NodeSlot[],
): { nodes: NodeSummary[]; placements: Record<string, string | null>; unplaced: UnplacedShard[] } {
  const firstFit = firstFitDecreasing(shards, targetNodes)
  if (firstFit.every((assignment) => assignment !== null)) {
    return applyAssignments(shards, targetNodes, firstFit)
  }
  const exact = exactPacking(shards, targetNodes)
  if (exact) return applyAssignments(shards, targetNodes, exact)
  return applyAssignments(shards, targetNodes, firstFit)
}

export function buildPlan(shards: Shard[], source: Topology, target: Topology): Plan {
  const sources: Record<string, string> = {}
  shards.forEach((shard) => {
    sources[shard.id] = shardSourceNode(source, shard.id) ?? '—'
  })
  const { nodes, placements, unplaced } = allocateShards(shards, target.nodes)
  const orderedUnplaced = unplaced
    .slice()
    .sort(
      (left, right) =>
        shards.findIndex((shard) => shard.id === left.shardId) -
        shards.findIndex((shard) => shard.id === right.shardId),
    )
  const requiredBytes = totalCheckpointBytes(shards)
  const availableBytes = target.nodes.reduce((sum, node) => sum + node.capacity, 0)
  const placedBytes = nodes.reduce((sum, node) => sum + node.used, 0)
  const freeBytes = nodes.reduce((sum, node) => sum + node.free, 0)
  const feasible = orderedUnplaced.length === 0
  const idleNodeIds = nodes.filter((node) => node.idle).map((node) => node.id)

  return {
    direction: directionFor(source.nodes.length, target.nodes.length),
    source,
    target,
    placements,
    sources,
    unplaced: orderedUnplaced,
    firstUnplaced: orderedUnplaced[0]?.shardId ?? null,
    feasible,
    retainedSourceLayout: !feasible,
    summary: {
      requiredBytes,
      availableBytes,
      placedBytes,
      unplacedBytes: requiredBytes - placedBytes,
      freeBytes,
      shortfallBytes: Math.max(0, requiredBytes - availableBytes),
      nodes,
      idleNodeIds,
    },
  }
}

export function referencePlans(
  shards: Shard[] = seedShards,
  constrainedCapacity = DEFAULT_CONSTRAINED_CAPACITY,
): { expand: Plan; shrink: Plan } {
  const source = buildSourceTopology(shards)
  return {
    shrink: buildPlan(
      shards,
      source,
      buildTargetTopology(REFERENCE_SHRINK_NODES, constrainedCapacity),
    ),
    expand: buildPlan(
      shards,
      source,
      buildTargetTopology(REFERENCE_EXPAND_NODES, DEFAULT_NODE_CAPACITY),
    ),
  }
}

export function shardSourceNode(source: Topology, shardId: string): string | null {
  return source.nodes.find((node) => node.shards.includes(shardId))?.id ?? null
}

export function pairDigest(shard: Shard): string {
  return `${shard.tensorHash}/${shard.optimizerHash}`
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function checkpointDigest(shards: Shard[] = seedShards): string {
  const body = shards.map((shard) => `${shard.id}:${pairDigest(shard)}`).join('|')
  return `cp-48200-${fnv1a(body)}`
}

export function checksum(shards: Shard[]): string {
  return shards.map((shard) => shard.tensorHash).join('-')
}

export type RunStatus = 'failed' | 'running' | 'completed' | 'interrupted'

export type NodeUsage = { id: string; used: number; capacity: number }

export type RunRecord = {
  runId: string
  revision: number
  sourceVersion: string
  targetVersion: string
  checkpointDigest: string
  direction: PlanDirection
  targetCount: number
  constrainedCapacity: number
  confirmedShards: string[]
  totalPairs: number
  failedStage: StageName | null
  status: RunStatus
  recovery: string
  feasible: boolean
  retainedSourceLayout: boolean
  firstUnplaced: string | null
  requiredBytes: number
  availableBytes: number
  placedBytes: number
  unplacedBytes: number
  freeBytes: number
  shortfallBytes: number
  idleNodeIds: string[]
  nodeUsage: NodeUsage[]
}

export function stageForConfirmed(count: number, totalPairs: number): StageName {
  if (count >= totalPairs) return '恢复并校验'
  if (count === 0) return '冻结训练步'
  if (count < Math.ceil(totalPairs / 2)) return '写入临时分片'
  return '提交目标拓扑'
}

function recoveryText(
  status: RunStatus,
  feasible: boolean,
  firstUnplaced: string | null,
  confirmed: number,
  totalPairs: number,
): string {
  if (status === 'failed' || !feasible) {
    return `不可恢复：目标容量不足，保留源布局，首个不可放置 ${firstUnplaced ?? '—'}`
  }
  if (status === 'interrupted') {
    return `已暂停：${confirmed}/${totalPairs} 配对已确认，未提交目标拓扑`
  }
  if (status === 'completed') {
    return `可恢复：${confirmed}/${totalPairs} 配对摘要一致（tensor + optimizer + step）`
  }
  return `待验证：已确认 ${confirmed}/${totalPairs} 配对`
}

export function createRunRecord(input: {
  runId: string
  revision: number
  plan: Plan
  checkpointDigest: string
  totalPairs: number
}): RunRecord {
  const { runId, revision, plan, checkpointDigest: digest, totalPairs } = input
  const status: RunStatus = plan.feasible ? 'running' : 'failed'
  return {
    runId,
    revision,
    sourceVersion: plan.source.version,
    targetVersion: plan.target.version,
    checkpointDigest: digest,
    direction: plan.direction,
    targetCount: plan.target.nodes.length,
    constrainedCapacity: plan.target.nodes[plan.target.nodes.length - 1]?.capacity ?? 0,
    confirmedShards: [],
    totalPairs,
    failedStage: plan.feasible ? null : '容量校验',
    status,
    recovery: recoveryText(status, plan.feasible, plan.firstUnplaced, 0, totalPairs),
    feasible: plan.feasible,
    retainedSourceLayout: plan.retainedSourceLayout,
    firstUnplaced: plan.firstUnplaced,
    requiredBytes: plan.summary.requiredBytes,
    availableBytes: plan.summary.availableBytes,
    placedBytes: plan.summary.placedBytes,
    unplacedBytes: plan.summary.unplacedBytes,
    freeBytes: plan.summary.freeBytes,
    shortfallBytes: plan.summary.shortfallBytes,
    idleNodeIds: plan.summary.idleNodeIds,
    nodeUsage: plan.summary.nodes.map((node) => ({
      id: node.id,
      used: node.used,
      capacity: node.capacity,
    })),
  }
}

function nextRevision(previous: RunRecord, patch: Partial<RunRecord>): RunRecord {
  return { ...previous, ...patch, revision: previous.revision + 1 }
}

export function confirmRunPair(
  record: RunRecord,
  shardId: string,
  shards: Shard[] = seedShards,
): RunRecord {
  if (record.status !== 'running' || record.confirmedShards.includes(shardId)) return record
  if (!shards.some((shard) => shard.id === shardId)) return record

  const confirmedShards = sortShardIds([...record.confirmedShards, shardId], shards)
  const completed = confirmedShards.length >= record.totalPairs
  const status: RunStatus = completed ? 'completed' : 'running'
  return nextRevision(record, {
    confirmedShards,
    status,
    failedStage: null,
    recovery: recoveryText(status, true, null, confirmedShards.length, record.totalPairs),
  })
}

export function interruptRun(record: RunRecord): RunRecord {
  if (record.status !== 'running' && record.status !== 'completed') return record
  return nextRevision(record, {
    status: 'interrupted',
    failedStage: null,
    recovery: recoveryText('interrupted', true, null, record.confirmedShards.length, record.totalPairs),
  })
}

export function resumeRun(record: RunRecord): RunRecord {
  if (record.status !== 'interrupted') return record
  return nextRevision(record, {
    status: 'running',
    failedStage: null,
    recovery: recoveryText('running', true, null, record.confirmedShards.length, record.totalPairs),
  })
}

export function nextUnconfirmedShard(record: RunRecord, shards: Shard[] = seedShards): string | null {
  return shards.find((shard) => !record.confirmedShards.includes(shard.id))?.id ?? null
}

export function runStage(record: RunRecord): StageName {
  if (record.failedStage) return record.failedStage
  return stageForConfirmed(record.confirmedShards.length, record.totalPairs)
}

export function stageIndex(stage: StageName | null): number {
  return stage === null ? -1 : STAGES.findIndex((item) => item === stage)
}

export function appendRunRecord(history: RunRecord[], record: RunRecord): RunRecord[] {
  return [...history, record]
}

export function planChecks(plan: Plan): { label: string; ok: boolean }[] {
  const usedTotal = plan.summary.nodes.reduce((sum, node) => sum + node.used, 0)
  const freeTotal = plan.summary.nodes.reduce((sum, node) => sum + node.free, 0)
  const idleFromNodes = plan.summary.nodes.filter((node) => node.idle).map((node) => node.id)
  const overCapacity = plan.summary.nodes.some((node) => node.used > node.capacity)
  const placedShards = seedShards.filter((shard) => plan.placements[shard.id])
  const placedPairs = placedShards.reduce((sum, shard) => sum + pairBytes(shard), 0)
  const allShardsAccounted = Object.keys(plan.placements).length === seedShards.length

  return [
    { label: '需求 = 已放置 + 未放置', ok: plan.summary.requiredBytes === plan.summary.placedBytes + plan.summary.unplacedBytes },
    { label: '可用 = 节点已用 + 节点余量', ok: plan.summary.availableBytes === usedTotal + freeTotal },
    { label: '每个节点 ≤ 给定容量', ok: !overCapacity },
    { label: '已放置字节 = 成对分片字节', ok: plan.summary.placedBytes === placedPairs },
    { label: '空闲节点已列出', ok: plan.summary.idleNodeIds.join(',') === idleFromNodes.join(',') },
    { label: '每个分片有确定去向或不可放置', ok: allShardsAccounted },
    { label: '容量结论与保留源布局一致', ok: plan.feasible === !plan.retainedSourceLayout },
  ]
}

export function formatPairs(shards: Shard[] = seedShards): string {
  return `${tensorBytes(shards)} GB tensor + ${optimizerBytes(shards)} GB optimizer`
}

export function minimumPairBytes(shards: Shard[] = seedShards): number {
  return Math.min(...shards.map(pairBytes))
}

export function restoreDigest(confirmed: string[], shards: Shard[] = seedShards): string {
  if (confirmed.length === 0) return '—'
  const ordered = shards.filter((shard) => confirmed.includes(shard.id))
  return `rs-${fnv1a(ordered.map((shard) => `${shard.id}:${pairDigest(shard)}`).join('|'))}`
}
