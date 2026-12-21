# MOA Studio

Start with a question and draw the path an answer should take. A planner can brief two parallel writers, a critic can compare their drafts, and a final model can synthesize the result. Select the provider and model separately for each step.

![MOA Studio interface](preview.png)

## Getting started

Node.js 22+ and a local Pi configuration. Open http://127.0.0.1:4317 and choose a preset. Rehearse before enabling live calls.

```sh
npm ci --ignore-scripts
npm run build
npm test
npm start
```

## Architecture

```mermaid
flowchart LR
  UI[React graph] --> Graph[Graph validation] --> Runner[Run controller]
  Runner --> Standalone[Local text artifacts]
  Runner --> Bridge[Paired Pi CLI]
```

## Usage notes

The standalone runner passes upstream outputs through a directed acyclic graph. The Pi bridge requires separate pairing. Review tool permissions and provider costs before running live. Rehearsals do not measure model quality or billing.
