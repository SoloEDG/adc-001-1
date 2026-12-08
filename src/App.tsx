import { useMemo, useState } from 'react'
import {
  Activity,
  ArrowRight,
  Check,
  ChevronsDown,
  ChevronsUp,
  CircleAlert,
  CircleCheck,
  Database,
  FileStack,
  History,
  ListChecks,
  Pause,
  Play,
  RotateCcw,
  Server,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import {
  DEFAULT_NODE_CAPACITY,
  DEFAULT_CONSTRAINED_CAPACITY,
  MAX_TARGET_NODES,
  MIN_TARGET_NODES,
  REFERENCE_EXPAND_NODES,
  REFERENCE_SHRINK_NODES,
  STAGES,
  appendRunRecord,
  buildPlan,
  buildSourceTopology,
  buildTargetTopology,
  checkpointDigest,
  confirmRunPair,
  createRunRecord,
  formatPairs,
  interruptRun,
  nextUnconfirmedShard,
  pairBytes,
  planChecks,
  resumeRun,
  restoreDigest,
  runStage,
  seedShards,
  stageIndex,
  totalCheckpointBytes,
  type Plan,
  type PlanDirection,
  type RunRecord,
  type RunStatus,
  type Shard,
  type StageName,
} from './domain'

const areas = [
  { id: 'topology', label: '拓扑与计划', icon: Server },
  { id: 'capacity', label: '容量摘要', icon: Database },
  { id: 'schedule', label: '迁移调度', icon: FileStack },
  { id: 'restore', label: '恢复验证', icon: ShieldCheck },
  { id: 'history', label: '运行记录', icon: History },
]

const statusLabels: Record<RunStatus, string> = {
  failed: '不可行',
  running: '进行中',
  completed: '已完成',
  interrupted: '已暂停',
}

function clampCapacity(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(DEFAULT_NODE_CAPACITY, Math.floor(value)))
}

function barWidth(used: number, capacity: number): number {
  if (capacity <= 0) return used > 0 ? 100 : 0
  return Math.min(100, (used / capacity) * 100)
}

function shardById(id: string): Shard {
  return seedShards.find((shard) => shard.id === id)!
}

function directionLabel(direction: PlanDirection): string {
  if (direction === 'expand') return '扩容'
  if (direction === 'shrink') return '缩容'
  return '同规模'
}

function PlanCard({
  plan,
  title,
  subtitle,
  active,
  onSelect,
}: {
  plan: Plan
  title: string
  subtitle: string
  active: boolean
  onSelect: () => void
}) {
  return (
    <section className={`plan-card${active ? ' plan-card-active' : ''}`}>
      <header className="plan-head">
        <div>
          <h3>
            {title}
            <span className={`mini-tag ${plan.feasible ? 'mini-ok' : 'mini-bad'}`}>
              {plan.feasible ? '可行' : '不可行'}
            </span>
          </h3>
          <p>{subtitle}</p>
        </div>
        <button className="plan-select" onClick={onSelect} aria-pressed={active}>
          {active ? '当前计划' : `切换到${title.replace('计划', '')}`}
        </button>
      </header>
      <div className="plan-topline">
        <span className="mono">{plan.target.version}</span>
        <span className="plan-route">
          {plan.source.nodes.length} 节点 <ArrowRight size={11} /> {plan.target.nodes.length} 节点
        </span>
      </div>
      <div className="plan-nodes">
        {plan.summary.nodes.map((node) => (
          <div
            key={node.id}
            className={`plan-node${node.idle ? ' plan-node-idle' : ''}${node.constrained ? ' plan-node-constrained' : ''}`}
          >
            <div className="plan-node-head">
              <span>
                <i className={`node-dot${node.idle ? ' node-dot-idle' : ''}`} />
                {node.id}
              </span>
              <span className="mono">
                {node.used}/{node.capacity} GB
              </span>
            </div>
            <div className="capacity">
              <span style={{ width: `${barWidth(node.used, node.capacity)}%` }} />
            </div>
            {node.idle ? (
              <div className="idle-node">
                <Pause size={11} />
                空闲节点 · 0 分片 · 余 {node.free} GB 可接收迁移
              </div>
            ) : (
              <div className="pair-list">
                {node.shards.map((shardId) => {
                  const shard = shardById(shardId)
                  return (
                    <div className="pair-chip" key={shardId}>
                      <b>{shard.id}</b>
                      <span>T {shard.bytes} GB</span>
                      <span>O {shard.optimizerBytes} GB</span>
                      <i>← {plan.sources[shardId]}</i>
                    </div>
                  )
                })}
              </div>
            )}
            <div className="plan-node-foot">
              <span>{node.constrained ? `受限节点 · 额度 ${node.capacity} GB` : `余量 ${node.free} GB`}</span>
              <span>{node.shards.length} 对</span>
            </div>
          </div>
        ))}
      </div>
      {plan.unplaced.length > 0 && (
        <div className="unplaced">
          <div className="unplaced-head">
            <TriangleAlert size={13} />
            未放置分片 · 保留源布局
          </div>
          {plan.unplaced.map((item, index) => (
            <div className={`unplaced-row${index === 0 ? ' unplaced-first' : ''}`} key={item.shardId}>
              <b>{item.shardId}</b>
              <span>{item.bytes} GB 成对</span>
              {index === 0 && <em>首个不可放置</em>}
            </div>
          ))}
        </div>
      )}
      <div className="cap-summary">
        <div>
          <span>需求</span>
          <b>{plan.summary.requiredBytes}</b>
          <i>GB</i>
        </div>
        <div>
          <span>可用</span>
          <b>{plan.summary.availableBytes}</b>
          <i>GB</i>
        </div>
        <div>
          <span>已放置</span>
          <b>{plan.summary.placedBytes}</b>
          <i>GB</i>
        </div>
        <div>
          <span>未放置</span>
          <b>{plan.summary.unplacedBytes}</b>
          <i>GB</i>
        </div>
        <div>
          <span>余量</span>
          <b>{plan.summary.freeBytes}</b>
          <i>GB</i>
        </div>
        <div>
          <span>空闲节点</span>
          <b>{plan.summary.idleNodeIds.length}</b>
          <i>个</i>
        </div>
      </div>
      <div className={`verdict ${plan.feasible ? 'verdict-ok' : 'verdict-bad'}`}>
        {plan.feasible ? <CircleCheck size={13} /> : <TriangleAlert size={13} />}
        {plan.feasible ? (
          <span>
            每个节点 ≤ 容量 · 全部 {seedShards.length} 对已放置
            <small>
              空闲：{plan.summary.idleNodeIds.length ? plan.summary.idleNodeIds.join('、') : '无'}
            </small>
          </span>
        ) : (
          <span>
            保留源布局 · 首个不可放置 <b>{plan.firstUnplaced}</b>
            <small>
              缺口 {plan.summary.shortfallBytes} GB · 未放置 {plan.summary.unplacedBytes} GB
            </small>
          </span>
        )}
      </div>
    </section>
  )
}

export function App() {
  const [targetCount, setTargetCount] = useState(REFERENCE_SHRINK_NODES)
  const [constrainedCapacity, setConstrainedCapacity] = useState(DEFAULT_CONSTRAINED_CAPACITY)
  const [direction, setDirection] = useState<'shrink' | 'expand'>('shrink')
  const [active, setActive] = useState('topology')
  const [history, setHistory] = useState<RunRecord[]>([])
  const [runCounter, setRunCounter] = useState(0)

  const source = useMemo(() => buildSourceTopology(seedShards), [])
  const shrinkPlan = useMemo(
    () => buildPlan(seedShards, source, buildTargetTopology(targetCount, constrainedCapacity)),
    [source, targetCount, constrainedCapacity],
  )
  const expandPlan = useMemo(
    () => buildPlan(seedShards, source, buildTargetTopology(REFERENCE_EXPAND_NODES, DEFAULT_NODE_CAPACITY)),
    [source],
  )
  const activePlan = direction === 'shrink' ? shrinkPlan : expandPlan
  const digest = useMemo(() => checkpointDigest(seedShards), [])
  const total = totalCheckpointBytes(seedShards)

  const latest = history.length > 0 ? history[history.length - 1] : null
  const matchesDraft =
    latest !== null &&
    latest.sourceVersion === activePlan.source.version &&
    latest.targetVersion === activePlan.target.version
  const verifiedIds = matchesDraft && latest ? latest.confirmedShards : []
  const confirmedCount = verifiedIds.length
  const currentStage: StageName | null = latest && !matchesDraft ? null : latest ? runStage(latest) : null
  const currentStageIndex = currentStage ? stageIndex(currentStage) : -1
  const failed = latest?.status === 'failed' || !activePlan.feasible
  const recoveryNow = activePlan.feasible
    ? `可恢复：${seedShards.length} 对 tensor + optimizer 可成对恢复`
    : `不可恢复：保留源布局；首个不可放置 ${activePlan.firstUnplaced}`
  const restoreHash = restoreDigest(verifiedIds)
  const checks = planChecks(activePlan)

  function scrollTo(id: string) {
    setActive(id)
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function startMigration() {
    const record = createRunRecord({
      runId: `run-${String(248 + runCounter).padStart(4, '0')}`,
      revision: 1,
      plan: activePlan,
      checkpointDigest: digest,
      totalPairs: seedShards.length,
    })
    setHistory((records) => appendRunRecord(records, record))
    setRunCounter((value) => value + 1)
  }

  function appendRevision(record: RunRecord) {
    setHistory((records) => appendRunRecord(records, record))
  }

  function confirmNext() {
    if (!latest || latest.status !== 'running' || !matchesDraft) return
    const shardId = nextUnconfirmedShard(latest)
    if (!shardId) return
    appendRevision(confirmRunPair(latest, shardId))
  }

  function toggleInterrupt() {
    if (!latest || latest.status === 'failed' || !matchesDraft) return
    appendRevision(latest.status === 'interrupted' ? resumeRun(latest) : interruptRun(latest))
  }

  function resetDraft() {
    setTargetCount(REFERENCE_SHRINK_NODES)
    setConstrainedCapacity(DEFAULT_CONSTRAINED_CAPACITY)
    setDirection('shrink')
    setActive('topology')
  }

  const stageProgress = latest && !matchesDraft ? -1 : currentStageIndex
  const doneCount = latest?.status === 'failed' ? 0 : latest?.status === 'completed' ? STAGES.length : Math.max(0, stageProgress)
  const verifiedPercent = confirmedCount === 0 ? 0 : Math.round((confirmedCount / seedShards.length) * 100)

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-mark">
            <Activity size={18} />
          </span>
          <span>
            Checkpoint Transfer Lab
            <small>TRAINING SYSTEMS / MIGRATION</small>
          </span>
        </a>
        <div className="top-meta">
          <span className="live-dot" />
          模拟集群在线 <span className="divider" /> run-0248 <button className="avatar">ML</button>
        </div>
      </header>
      <div className="layout">
        <aside className="rail">
          <div className="rail-title">工作区</div>
          <nav>
            {areas.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                className={active === id ? 'nav-item selected' : 'nav-item'}
                onClick={() => scrollTo(id)}
              >
                <Icon size={17} />
                {label}
                {id === 'restore' && latest?.status === 'completed' && matchesDraft && (
                  <Check className="nav-check" size={15} />
                )}
              </button>
            ))}
          </nav>
          <div className="rail-bottom">
            <div className="rail-title">当前任务</div>
            <div className="task-card">
              <span className="task-status">RUNNING</span>
              <b>decoder-v4 / 18B</b>
              <small>step 48,200 · optimizer AdamW</small>
              <small>global batch 512</small>
            </div>
            <button className="rail-link" onClick={resetDraft}>
              <RotateCcw size={14} />
              重置参数（保留运行记录）
            </button>
          </div>
        </aside>
        <section className="work-area">
          <div className="page-head">
            <div>
              <div className="crumb">TRAINING / ELASTICITY / RUN-0248</div>
              <h1>弹性检查点迁移</h1>
              <p>比较扩容与缩容的分片去向，验证容量边界、成对迁移与恢复摘要。</p>
            </div>
            <button className="primary" onClick={startMigration}>
              <Play size={15} fill="currentColor" />
              运行迁移
            </button>
          </div>

          <div className="metrics">
            <div className="metric">
              <span>检查点总量</span>
              <b>
                {total}
                <i> GB</i>
              </b>
              <small>{formatPairs(seedShards)}</small>
            </div>
            <div className="metric">
              <span>当前计划</span>
              <b className="metric-word">
                {directionLabel(activePlan.direction)} {activePlan.source.nodes.length} → {activePlan.target.nodes.length}
              </b>
              <small>
                {activePlan.feasible ? '容量可行 · 全部分片有去向' : `容量不足 · 首个不可放置 ${activePlan.firstUnplaced}`}
              </small>
            </div>
            <div className="metric">
              <span>恢复一致性</span>
              <b>
                {matchesDraft ? verifiedPercent : 0}
                <i> %</i>
              </b>
              <small>
                {matchesDraft
                  ? `已确认 ${confirmedCount}/${seedShards.length} 对 · ${latest?.status === 'completed' ? '摘要一致' : '待验证'}`
                  : '参数已变更 · 等待重新验证'}
              </small>
            </div>
            <div className="metric">
              <span>目标余量</span>
              <b>
                {activePlan.summary.freeBytes}
                <i> GB</i>
              </b>
              <small>
                {activePlan.summary.idleNodeIds.length
                  ? `空闲节点 ${activePlan.summary.idleNodeIds.join('、')}`
                  : failed
                    ? `缺口 ${activePlan.summary.shortfallBytes} GB`
                    : '无空闲节点'}
              </small>
            </div>
          </div>

          <div className="content-grid">
            <article id="topology" className="panel topology-panel">
              <div className="panel-head">
                <div>
                  <h2>拓扑与分片映射</h2>
                  <p>源拓扑固定为 4 节点；调整目标节点数与末节点容量，成对比对扩容 / 缩容计划。</p>
                </div>
                <span className="tag">PAIR MIGRATION · TENSOR + OPTIMIZER</span>
              </div>

              <div className="source-strip">
                <div className="source-title">
                  <Server size={13} />
                  <b>源拓扑</b>
                  <span className="mono">{source.version}</span>
                  <small>{total} GB · {seedShards.length} 对</small>
                </div>
                <div className="source-nodes">
                  {source.nodes.map((node) => {
                    const used = node.shards.reduce((sum, id) => sum + pairBytes(shardById(id)), 0)
                    return (
                      <div className="source-node" key={node.id}>
                        <div className="source-node-head">
                          <span>
                            <i className="node-dot" />
                            {node.id}
                          </span>
                          <span className="mono">
                            {used}/{node.capacity} GB
                          </span>
                        </div>
                        <div className="pair-list">
                          {node.shards.map((id) => (
                            <div className="pair-chip pair-chip-compact" key={id}>
                              <b>{id}</b>
                              <span>
                                {shardById(id).bytes}T + {shardById(id).optimizerBytes}O
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="controls">
                <div className="segmented" role="group" aria-label="迁移方向">
                  <button
                    className={direction === 'shrink' ? 'seg-active' : ''}
                    onClick={() => setDirection('shrink')}
                  >
                    <ChevronsDown size={13} />
                    缩容
                  </button>
                  <button
                    className={direction === 'expand' ? 'seg-active' : ''}
                    onClick={() => setDirection('expand')}
                  >
                    <ChevronsUp size={13} />
                    扩容
                  </button>
                </div>
                <div className="param-row">
                  <div className="stepper">
                    <span>缩容目标节点</span>
                    <button
                      aria-label="减少节点"
                      onClick={() => setTargetCount((value) => Math.max(MIN_TARGET_NODES, value - 1))}
                    >
                      −
                    </button>
                    <b>{targetCount}</b>
                    <button
                      aria-label="增加节点"
                      onClick={() => setTargetCount((value) => Math.min(MAX_TARGET_NODES, value + 1))}
                    >
                      +
                    </button>
                  </div>
                  <label className="param-field">
                    <span>末节点可用空间</span>
                    <input
                      type="number"
                      min={0}
                      max={DEFAULT_NODE_CAPACITY}
                      value={constrainedCapacity}
                      onChange={(event) => setConstrainedCapacity(clampCapacity(Number(event.target.value)))}
                    />
                    <small>GB</small>
                  </label>
                </div>
              </div>

              {latest && !matchesDraft && (
                <div className="banner">
                  <History size={14} />
                  参数已变更：已按当前参数重新计算容量、状态摘要与恢复结论；{latest.runId} 的历史快照保持原样。
                </div>
              )}
              {!latest && (
                <div className="banner">
                  <CircleAlert size={14} />
                  尚无运行记录：以下为当前参数的实时预演，点击“运行迁移”才会写入运行记录。
                </div>
              )}
              {latest && matchesDraft && (
                <div className="banner banner-ok">
                  <CircleCheck size={14} />
                  当前参数与 {latest.runId} 一致 · 修订 {latest.revision} · 失败阶段 {latest.failedStage ?? '无'}
                </div>
              )}

              <div className="validation">
                <div className="validation-item">
                  <ListChecks size={14} />
                  <span>容量校验</span>
                  <b className={activePlan.feasible ? 'text-ok' : 'text-bad'}>
                    {activePlan.feasible ? '通过' : '未通过'}
                  </b>
                </div>
                <div className="validation-item">
                  <Database size={14} />
                  <span>输入检查点摘要</span>
                  <b className="mono">{digest}</b>
                </div>
                <div className="validation-item">
                  <ShieldCheck size={14} />
                  <span>恢复结论</span>
                  <b className={activePlan.feasible ? 'text-ok' : 'text-bad'}>{recoveryNow}</b>
                </div>
              </div>

              <div className="compare-grid" id="capacity">
                <PlanCard
                  plan={shrinkPlan}
                  title="缩容计划"
                  subtitle={`4 → ${targetCount} 节点 · 末节点 ${constrainedCapacity} GB`}
                  active={direction === 'shrink'}
                  onSelect={() => setDirection('shrink')}
                />
                <PlanCard
                  plan={expandPlan}
                  title="扩容计划"
                  subtitle={`4 → ${REFERENCE_EXPAND_NODES} 节点 · 全部 ${DEFAULT_NODE_CAPACITY} GB`}
                  active={direction === 'expand'}
                  onSelect={() => setDirection('expand')}
                />
              </div>

              <div className="checks">
                <div className="checks-head">
                  <ListChecks size={14} />
                  <b>容量摘要与计划一致性</b>
                  <small>当前计划 · {activePlan.target.version}</small>
                </div>
                <div className="check-grid">
                  {checks.map((check) => (
                    <span className={check.ok ? 'check-ok' : 'check-bad'} key={check.label}>
                      {check.ok ? <Check size={12} /> : <TriangleAlert size={12} />}
                      {check.label}
                    </span>
                  ))}
                </div>
              </div>

              <div className="legend">
                <span>
                  <i className="legend-a" />T 张量权重
                </span>
                <span>
                  <i className="legend-b" />O 优化器状态
                </span>
                <span className="hint">每对 tensor + optimizer 必须落在同一目标节点；空闲节点单独列出</span>
              </div>
            </article>

            <article id="schedule" className="panel schedule-panel">
              <div className="panel-head">
                <div>
                  <h2>迁移检查点</h2>
                  <p>逐对确认分片后才能写入恢复摘要；每个确认动作追加新修订。</p>
                </div>
                <span className={`tag ${latest?.status === 'failed' ? 'tag-red' : latest?.status === 'interrupted' ? 'tag-orange' : ''}`}>
                  {latest ? statusLabels[latest.status].toUpperCase() : 'IDLE'}
                </span>
              </div>
              {failed && (
                <div className="failure-banner">
                  <TriangleAlert size={14} />
                  失败阶段：容量校验 · 保留源布局 · 首个不可放置 {activePlan.firstUnplaced}
                </div>
              )}
              <ol className="steps">
                {STAGES.map((item, index) => {
                  const isDone = index < doneCount
                  const isCurrent = !failed && index === stageProgress && !isDone && latest !== null
                  return (
                    <li key={item} className={isDone ? 'done' : isCurrent ? 'current' : ''}>
                      <span className="step-icon">{isDone ? <Check size={13} /> : index + 1}</span>
                      <div>
                        <b>{item}</b>
                        <small>
                          {[
                            'step 48,200 已固定',
                            `${confirmedCount} 对已确认`,
                            '目标拓扑与容量边界',
                            'tensor / optimizer / step',
                          ][index]}
                        </small>
                      </div>
                      <time>{isDone ? ['09:41:03', '09:41:08', '09:41:12', '09:41:31'][index] : '—'}</time>
                    </li>
                  )
                })}
              </ol>
              <div className="checkpoint">
                <div>
                  <FileStack size={17} />
                  <b>checkpoint-48200</b>
                </div>
                <small>
                  {seedShards.length} 对 · {total} GB · {digest} · {confirmedCount}/{seedShards.length} 已确认
                </small>
                <div className="checkpoint-actions">
                  <button disabled={!latest || latest.status !== 'running' || !matchesDraft} onClick={confirmNext}>
                    <Check size={12} />
                    确认下一分片
                  </button>
                  <button disabled={!latest || latest.status === 'failed' || !matchesDraft} onClick={toggleInterrupt}>
                    {latest?.status === 'interrupted' ? <Play size={12} /> : <Pause size={12} />}
                    {latest?.status === 'interrupted' ? '继续迁移' : '模拟中断'}
                  </button>
                  {latest && !matchesDraft && (
                    <span className="stale-hint">
                      <CircleAlert size={11} />
                      当前计划与 {latest.runId} 不一致，需重新运行后确认
                    </span>
                  )}
                </div>
              </div>
              <div className="notice">
                <CircleAlert size={16} />
                <span>
                  {!latest
                    ? '尚未运行：确认动作只对已创建的运行记录生效。'
                    : latest.status === 'failed'
                      ? `目标容量不足，保留源布局；首个不可放置 ${latest.firstUnplaced}。`
                      : latest.status === 'completed'
                        ? '全部分片对已确认，tensor + optimizer + step 摘要一致。'
                        : latest.status === 'interrupted'
                          ? `已停在已确认边界（${latest.confirmedShards.join('、') || '无'}）；继续时跳过这些分片。`
                          : !matchesDraft
                            ? '参数已变更：恢复验证需重新运行；历史记录不被覆盖。'
                            : '每确认一对分片追加一条修订，旧修订保留在运行记录。'}
                </span>
              </div>
            </article>

            <article id="restore" className="panel table-panel">
              <div className="panel-head">
                <div>
                  <h2>分片恢复验证</h2>
                  <p>当前计划目标节点下逐对比较 tensor 与 optimizer 摘要。</p>
                </div>
                <span className="muted-label mono">
                  {digest} → {restoreHash}
                </span>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Shard</th>
                      <th>源节点</th>
                      <th>目标节点</th>
                      <th>Tensor</th>
                      <th>Optimizer</th>
                      <th>Global step</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {seedShards.map((shard) => {
                      const target = activePlan.placements[shard.id]
                      const origin = activePlan.sources[shard.id]
                      const verified = verifiedIds.includes(shard.id)
                      const status = !target ? '未放置' : verified ? '一致' : '待验证'
                      return (
                        <tr key={shard.id}>
                          <td>
                            <b>{shard.id}</b>
                          </td>
                          <td className="mono">{origin}</td>
                          <td className="mono">{target ?? '—'}</td>
                          <td className="mono">
                            {shard.tensorHash} → {target ? shard.tensorHash : '—'}
                          </td>
                          <td className="mono">
                            {shard.optimizerHash} → {target ? shard.optimizerHash : '—'}
                          </td>
                          <td className="mono">48,200</td>
                          <td>
                            <span
                              className={
                                !target
                                  ? 'status-bad'
                                  : verified
                                    ? 'status-ok'
                                    : 'status-pending'
                              }
                            >
                              {status}
                            </span>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <div className="restore-foot">
                <span>
                  <ShieldCheck size={13} />
                  恢复结论：{activePlan.feasible ? `可恢复（待确认 ${confirmedCount}/${seedShards.length}）` : `不可恢复 · 首个不可放置 ${activePlan.firstUnplaced}`}
                </span>
                <span className="mono">verified digest {restoreHash}</span>
              </div>
            </article>

            <article id="history" className="panel table-panel history-panel">
              <div className="panel-head">
                <div>
                  <h2>运行记录</h2>
                  <p>
                    保留源 / 目标拓扑版本、输入检查点摘要、已确认分片与失败阶段；新结果只追加，不覆盖历史。
                  </p>
                </div>
                <span className="tag">
                  {history.length} SNAPSHOTS · APPEND ONLY
                </span>
              </div>
              {history.length === 0 ? (
                <div className="history-empty">
                  <History size={16} />
                  尚无快照。点击“运行迁移”后，每次确认 / 暂停都会追加一条修订。
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="history-table">
                    <thead>
                      <tr>
                        <th>运行</th>
                        <th>修订</th>
                        <th>方向</th>
                        <th>源拓扑版本</th>
                        <th>目标拓扑版本</th>
                        <th>输入检查点摘要</th>
                        <th>已确认分片</th>
                        <th>失败阶段</th>
                        <th>结论</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history
                        .slice()
                        .reverse()
                        .map((record, index) => (
                          <tr
                            key={`${record.runId}-${record.revision}`}
                            className={index === 0 ? 'history-latest' : ''}
                          >
                            <td>
                              <b>{record.runId}</b>
                            </td>
                            <td className="mono">r{record.revision}</td>
                            <td>{directionLabel(record.direction)}</td>
                            <td className="mono">{record.sourceVersion}</td>
                            <td className="mono">{record.targetVersion}</td>
                            <td className="mono">{record.checkpointDigest}</td>
                            <td className="mono">
                              {record.confirmedShards.length ? record.confirmedShards.join(',') : '—'}
                            </td>
                            <td>{record.failedStage ?? '—'}</td>
                            <td>
                              <span className={`run-status run-${record.status}`}>
                                {statusLabels[record.status]}
                              </span>
                              <small className="run-recovery">{record.recovery}</small>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="history-foot">
                <span>
                  <History size={13} />
                  历史快照只读 · 参数变更会生成新的验证结果，但不会改写既有记录。
                </span>
                <span className="mono">
                  最近：{latest ? `${latest.runId} r${latest.revision}` : '—'}
                </span>
              </div>
            </article>
          </div>

          <footer>
            <span>Simulation model · tensor 与 optimizer 摘要为确定性样例数据，二者成对迁移。</span>
            <span>
              local experiment / snapshots {history.length}
            </span>
          </footer>
        </section>
      </div>
    </main>
  )
}
