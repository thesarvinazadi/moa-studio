# MOA Studio

Design a team of language models on a canvas. Give each node a job, choose its model and draw connections to decide whose work it sees. Rehearse the graph before spending money on a live run.

![MOA Studio showing a planner, worker, critic and final synthesis](preview.png)

## Try a three-step review

Use Node.js 22 or later and a local Pi installation with configured models. Run these commands from the repository root:

```sh
npm ci --ignore-scripts
npm run build
npm start
```

Open **http://127.0.0.1:4317**. Use the numeric address rather than `localhost`. Run one server per data directory.

1. Choose **Refinement chain**. Inspect the instructions and provider on each node.
2. Enter a small task, such as “Write a release note explaining why unsaved edits now survive a connection drop.”
3. Select **Rehearse**. Check the execution order and the final destination. The rehearsal uses simulated output, so it cannot tell you which model writes better.
4. Before a live run, review the routes, limits and text that each provider will receive. Missing cost information does not mean a call is free.

## What a connection means

```mermaid
flowchart LR
  Draft --> Critic --> Revision
  Draft --> Revision
```

A node receives the outputs of its direct predecessors. In this example, the second edge into Revision lets it read the original draft alongside the critique. Remove that edge and Revision gets only the critique from upstream.

[Graph validation](shared/graph.ts) rejects cycles and disconnected work. A run can use up to 40 calls, with one to three nodes running at once and a timeout of 30–900 seconds.

## Execution and storage

- **Standalone:** [the runner](src/runner.ts) manages text artifacts. It does not give a model a project shell.
- **Pi bridge:** [the bridge](src/pi-bridge.ts) pairs with a Pi CLI session. Check the project and permissions before dispatching work.
- **Local state:** treat `data/` as private. A local editor does not make remote model calls private. Export the graph before moving to another machine.

Run `npm test` for the automated suite. For a new workflow, start with [the preset registry](shared/presets.ts).
