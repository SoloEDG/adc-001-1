# adc-001 Checkpoint Transfer Lab

Local run

```bash
npm ci
npm run dev
```

Checks

```bash
npm run typecheck
npm test
npm run build
```

Container run

```bash
docker compose up --build
```

The workbench compares shrink and expand checkpoint migration plans. Source topology is
fixed at 4 nodes (128 GB each); the target count and the last target node's free space are
adjustable. Every tensor shard moves together with its optimizer state as one indivisible
pair, so a pair always lands on a single target node and no node may exceed its capacity.
Idle target nodes are listed explicitly. When the target topology cannot hold every pair,
the plan keeps the source layout and reports the first unplaceable shard.

Each migration run is appended to the run history with its source/target topology versions,
input checkpoint digest, confirmed shard pairs, and failed stage. Confirming a pair, pausing
or resuming appends a new revision; changing parameters re-derives the capacity, digest and
recovery verdict against the new plan, while all earlier snapshots stay untouched.

Tensor and optimizer digests are deterministic sample data.
