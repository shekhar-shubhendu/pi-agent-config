# AGENTS.md

## What this is

`pi-agent-config` is a Node.js (ESM, TypeScript) package of Pi extensions and agent configuration. Extensions live in `extensions/`, install logic lives in `bin/`, and tests live in `tests/`.

## Commands

- Install dependencies: `npm install`
- Run tests: `npm test` (runs `node --test tests/*.test.ts`)

## Conventions

- TypeScript is run directly via Node's type stripping; no build step.
- Add or change behavior in `extensions/` (or `bin/` for install logic).
- Add a matching test under `tests/` when changing behavior.
- Do not make any commits.
