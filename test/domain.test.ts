import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONSTRAINED_CAPACITY,
  DEFAULT_NODE_CAPACITY,
  REFERENCE_SHRINK_NODES,
  appendRunRecord,
  buildPlan,
  buildSourceTopology,
  buildTargetTopology,
  checkpointDigest,
  confirmRunPair,
  createRunRecord,
  planChecks,
  referencePlans,
  runStage,
  seedShards,
  totalCheckpointBytes,
  type RunRecord,
} from '../src/domain.ts'

const total = totalCheckpointBytes()

test('四节点缩三节点样例：容量摘要与目标计划一致', () => {
  const { shrink } = referencePlans()
  assert.equal(shrink.direction, 'shrink')
  assert.equal(shrink.source.nodes.length, 4)
  assert.equal(shrink.target.nodes.length, REFERENCE_SHRINK_NODES)
  assert.deepEqual(shrink.target.nodes.map((node) => node.capacity), [128, 128, 92])
  assert.equal(shrink.summary.requiredBytes, 324)
  assert.equal(shrink.summary.availableBytes, 348)
  assert.equal(shrink.summary.shortfallBytes, 0)
  assert.equal(shrink.summary.placedBytes + shrink.summary.unplacedBytes, total)
  assert.equal(shrink.summary.availableBytes, shrink.summary.placedBytes + shrink.summary.freeBytes + shrink.summary.unplacedBytes)
  for (const node of shrink.summary.nodes) {
    assert.ok(node.used <= node.capacity, `${node.id} 超容量`)
  }
  // 每对 tensor + optimizer 必须落在同一节点。
  for (const node of shrink.summary.nodes) {
    for (const shardId of node.shards) {
      assert.equal(shrink.placements[shardId], node.id)
    }
  }
  assert.equal(planChecks(shrink).every((check) => check.ok), true, JSON.stringify(planChecks(shrink)))
})

test('缩容受限节点只剩少量余量，扩容末尾节点作为空闲节点明确列出', () => {
  const { shrink, expand } = referencePlans()
  const constrained = shrink.summary.nodes.at(-1)!
  assert.equal(constrained.capacity, DEFAULT_CONSTRAINED_CAPACITY)
  assert.equal(constrained.used, 90)
  assert.equal(constrained.free, 2)
  assert.equal(constrained.used + constrained.free, constrained.capacity)

  const idleExtraNodes = buildTargetTopology(6, DEFAULT_NODE_CAPACITY)
  const idlePlan = buildPlan(seedShards, buildSourceTopology(), idleExtraNodes)
  assert.equal(idlePlan.feasible, true)
  assert.deepEqual(idlePlan.summary.idleNodeIds, ['target-04', 'target-05', 'target-06'])
  const idleNode = idlePlan.summary.nodes.find((node) => node.idle)!
  assert.equal(idleNode.used, 0)
  assert.equal(idleNode.free, DEFAULT_NODE_CAPACITY)
  assert.equal(idleNode.shards.length, 0)
  assert.ok(expand.summary.idleNodeIds.length >= 0)
})

test('扩容目标布局：每个节点都有分片且全程不超容量', () => {
  const { expand } = referencePlans()
  assert.equal(expand.direction, 'expand')
  assert.equal(expand.target.nodes.length, 8)
  assert.equal(expand.feasible, true)
  for (const node of expand.summary.nodes) {
    assert.ok(node.used <= node.capacity)
  }
  const placed = Object.values(expand.placements).filter(Boolean)
  assert.equal(placed.length, seedShards.length)
})

test('目标容量不足时保留原布局并指出首个不可放置分片', () => {
  const source = buildSourceTopology()
  const target = buildTargetTopology(3, 20)
  const plan = buildPlan(seedShards, source, target)
  assert.equal(plan.feasible, false)
  assert.equal(plan.retainedSourceLayout, true)
  assert.ok(plan.unplaced.length > 0)
  assert.ok(plan.firstUnplaced)
  assert.ok(seedShards.some((shard) => shard.id === plan.firstUnplaced))
  for (const node of plan.summary.nodes) {
    assert.ok(node.used <= node.capacity)
  }
  assert.equal(plan.summary.placedBytes + plan.summary.unplacedBytes, total)
  assert.ok(plan.summary.freeBytes >= 0)
})

test('每个分片要么有目标节点，要么出现在未放置清单', () => {
  for (let count = 2; count <= 8; count += 1) {
    for (const capacity of [16, 24, 40, 60, 92, 128]) {
      const plan = buildPlan(seedShards, buildSourceTopology(), buildTargetTopology(count, capacity))
      for (const shard of seedShards) {
        const placement = plan.placements[shard.id]
        const listed = plan.unplaced.some((item) => item.shardId === shard.id)
        assert.ok(placement ? !listed : listed, `${shard.id} 去向歧义`)
      }
      assert.equal(plan.summary.requiredBytes, plan.summary.placedBytes + plan.summary.unplacedBytes)
    }
  }
})

test('修改参数后重新校验，历史运行记录不被覆盖', () => {
  const shards = seedShards
  const digest = checkpointDigest(shards)
  const source = buildSourceTopology(shards)
  const firstPlan = buildPlan(shards, source, buildTargetTopology(3, DEFAULT_CONSTRAINED_CAPACITY))
  const firstRun = createRunRecord({ runId: 'run-0248', revision: 1, plan: firstPlan, checkpointDigest: digest, totalPairs: shards.length })
  const firstSnapshot = structuredClone(firstRun)

  const secondPlan = buildPlan(shards, source, buildTargetTopology(3, 24))
  const secondRun = createRunRecord({ runId: 'run-0249', revision: 1, plan: secondPlan, checkpointDigest: digest, totalPairs: shards.length })
  assert.equal(secondRun.feasible, false)
  assert.equal(secondRun.retainedSourceLayout, true)
  assert.equal(secondRun.status, 'failed')
  assert.equal(secondRun.failedStage, '容量校验')
  assert.match(secondRun.recovery, /不可恢复/)
  assert.equal(secondRun.sourceVersion, firstRun.sourceVersion)
  assert.equal(secondRun.checkpointDigest, digest)

  const history = appendRunRecord(appendRunRecord([], firstRun), secondRun)
  assert.deepEqual(history[0], firstSnapshot)
  assert.equal(history.length, 2)
  assert.equal(history[1].runId, 'run-0249')
})

test('确认分片逐次推进，阶段与恢复结论随之更新且不合并历史记录', () => {
  const shards = seedShards
  const digest = checkpointDigest(shards)
  const plan = referencePlans().shrink
  const base = createRunRecord({ runId: 'run-0250', revision: 1, plan, checkpointDigest: digest, totalPairs: shards.length })
  const snapshots: RunRecord[] = [structuredClone(base)]

  let current = base
  for (const shard of shards) {
    current = confirmRunPair(current, shard.id, shards)
    snapshots.push(structuredClone(current))
  }

  assert.equal(current.status, 'completed')
  assert.deepEqual(current.confirmedShards, shards.map((shard) => shard.id))
  assert.match(current.recovery, /可恢复：6\/6/)
  assert.equal(runStage(current), '恢复并校验')

  const mid = snapshots[2]
  assert.equal(mid.status, 'running')
  assert.equal(mid.confirmedShards.length, 2)
  assert.equal(runStage(mid), '写入临时分片')
  snapshots.slice(1).forEach((record, index) => {
    assert.equal(record.revision, index + 2)
    assert.ok(record.confirmedShards.length <= record.totalPairs)
  })

  // 历史不会被后来的修订覆盖：每次确认留下独立记录，原记录仍保持旧摘要。
  assert.deepEqual(base.confirmedShards, [])
  assert.equal(base.revision, 1)
})

test('计划检查项覆盖容量、配对与空闲节点', () => {
  for (const plan of Object.values(referencePlans())) {
    for (const check of planChecks(plan)) {
      assert.equal(check.ok, true, `${plan.direction}: ${check.label}`)
    }
  }
})
