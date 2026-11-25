---
name: orchestrate-issue
description: Orchestrates an end-to-end SDLC lifecycle for any GitHub issue using the deterministic BV-OS state machine. Activates whenever the user provides an issue URL or issue number to solve, investigate, or implement (e.g., "orchestrate issue 74", "start issue #74", "work on issue https://github.com/.../issues/74").
---

# BV-OS Issue Orchestrator Skill (`orchestrate-issue`)

This skill coordinates the end-to-end lifecycle for a GitHub issue using deterministic verbs (`bv <verb>`) and specialized subagents.

> [!TIP]
> **Preferred Execution Mode:** For issues with established acceptance criteria, recommend running headless execution:
> ```bash
> bv run-issue <id>
> ```
> This executes all deterministic gates in a single synchronous process with **0 LLM tokens and 0 conversational turns**.

The root agent operates strictly as an **orchestrator**: it never authors tests, edits source code, or performs manual audits directly.

---

## 1. Intake & Issue Resolution

1. **Extract Target Issue:**
   - Parse the issue number `<id>` and repository from the user's input or URL.
   - If only an issue number is given (e.g. `74`), detect the repository from `git remote get-url origin` or default to the blueprint repository (`reymundolopez/bv-blueprint`).

2. **Fetch Issue Description Automatically:**
   Run `gh issue view` or `bv read-issue <id>` to inspect requirements and ACs:
   ```bash
   bv read-issue <id>
   ```

3. **Initialize the Issue State Machine:**
   Start the issue to create `.bv/state/ISSUE-<id>.json`, activate the session lock, and checkout the feature branch:
   ```bash
   bv start-issue <id>
   ```

4. **Verify Ledger:**
   ```bash
   bv ledger --issue <id>
   ```

---

## 2. Orchestration Protocol (Sequential Subagents & Deterministic Gates)

Never skip phases. Execute phases in order:

```mermaid
flowchart LR
    Start([User Request]) --> Planner["1. planner (<=20 turns)\n(plan.md)"]
    Planner --> QA["2. qa (<=20 turns)\n(write-red)"]
    QA --> Coder["3. coder (<=50 turns)\n(gate-green)"]
    Coder --> Review["4. bv review-static\n(Deterministic Review)"]
    Review -.->|Warnings or --deep-review| Reviewer["reviewer subagent"]
    Review --> Ship["5. bv ship\n& watch-ci"]
    Reviewer --> Ship
    Ship --> Done([Close Issue])
```

### Phase 1: Planning (`planner` subagent, budget <= 20 turns, model: `inherit`)
- **Role:** Systems Architect & Product Planner.
- **Model Routing:** Always use `Model: "inherit"` via `invoke_subagent` so `planner` inherits the active orchestrator session's model (e.g., Gemini 4 Argon).
- **Task:** Unify scope and technical architecture into `.bv/packets/ISSUE-<id>/plan.md` with:
  - **Section 1: Black-Box Acceptance Criteria** (falsifiable expected outputs).
  - **Section 2: White-Box Technical Blueprint** (affected modules, APIs, route/proxy changes, architectural constraints).
- **Rule:** Navigate with `bv map`, `bv symbol`, `bv refs`, multi-file `bv outline`, and batched `bv read-symbol` instead of sequential `find`/`ls`/`grep` or 200-line chunking. Batch independent tool calls in parallel per turn (target >=3 tools/turn during discovery; avoid single-tool turns).
- **Packet:** `.bv/packets/ISSUE-<id>/plan.md`
- **Action:** Transition phase with `bv set-phase plan --issue <id>`, invoke `planner` subagent (`Model: "inherit"`), and publish the plan comment:
  ```bash
  bv post-comment plan --issue <id>
  ```

### Phase 2: QA Acceptance (`qa` worker, budget <= 20 turns, model: `gemini-4-hydrogen-medium`)
- **Role:** QA Acceptance Engineer.
- **Model Routing:** Strictly pin to `gemini-4-hydrogen-medium` (`Gemini 4 Hydrogen (Medium)`). Because `invoke_subagent` only accepts generic tiers (`inherit`, `flash_lite`, `flash`, `pro`), spawn `qa` via `swarm(action: "add", name: "qa", model: "gemini-4-hydrogen-medium", brief: ...)` so it never inherits a non-Hydrogen session model or falls back to Gemini 3.8 Flash.
- **Task:** Author failing (RED) acceptance tests based strictly on `plan.md` Section 1 ACs.
- **Constraint:** Must NEVER edit `apps/**` or `packages/**` source code. Use `bv map`, `bv symbol`, `bv refs`, multi-file `bv outline`, and batched `bv read-symbol` (instead of sequential `find`/`ls`/`grep` or 200-line chunking) and batch >=3 independent tool calls per turn during discovery.
- **Packet:** `.bv/packets/ISSUE-<id>/red.md`
- **Locking:** Author tests and lock with `bv write-red <test-file> --issue <id>`.
- **Action:** Transition phase with `bv set-phase red --issue <id>`, spawn `qa` pinned to `gemini-4-hydrogen-medium`, verify tests fail, and post red comment:
  ```bash
  bv post-comment red --issue <id>
  ```

### Phase 3: Implementation (`coder` worker, budget <= 50 turns, model: `gemini-4-hydrogen-medium`)
- **Role:** Full-Stack Developer.
- **Model Routing:** Strictly pin to `gemini-4-hydrogen-medium` (`Gemini 4 Hydrogen (Medium)`) via `swarm(action: "add", name: "coder", model: "gemini-4-hydrogen-medium", brief: ...)`.
- **Task:** Implement minimal, clean code changes under `apps/**` and `packages/**` to turn the locked RED tests green.
- **Constraint:** Must NEVER modify locked RED test files of the active issue, `scripts/**`, or `.agents/**`. Historical regression tests whose requirements have been intentionally superseded can be maintained and updated only as part of explicit architectural maintenance issues.
- **Rule:** Navigate with `bv map`, `bv symbol`, `bv refs`, multi-file `bv outline`, and batched `bv read-symbol` instead of sequential `find`/`ls`/`grep` or 200-line chunking. Batch >=3 independent tool calls per turn during discovery; avoid single-tool turns.
- **Packet:** `.bv/packets/ISSUE-<id>/code.md`
- **Verification:** Ensure `bv gate-green --issue <id>` passes cleanly.
- **Action:** Transition phase with `bv set-phase code --issue <id>`, spawn `coder` pinned to `gemini-4-hydrogen-medium`, verify tests pass, and post green comment:
  ```bash
  bv post-comment green --issue <id>
  ```

### Phase 4: Deterministic Review Gate & Optional Deep Review
- **Default (Deterministic Mode):** Per `sdlc.config.json`, the review phase executes deterministically:
  1. Transition phase:
     ```bash
     bv set-phase review --issue <id>
     ```
  2. Run static review:
     ```bash
     bv review-static --issue <id>
     ```
  3. If static review passes cleanly (exit 0, no warnings), publish the review comment directly:
     ```bash
     bv post-comment review --issue <id>
     ```
- **Deep Review Mode (`reviewer` worker, model: `gemini-4-hydrogen-medium`):**
  - Spawn the `reviewer` worker (pinned to `model: "gemini-4-hydrogen-medium"` via `swarm`) **only** if:
    a) `bv review-static` returns non-zero / flags architectural warnings, OR
    b) The user explicitly requested `--deep-review`.
  - The worker audits the branch diff, writes `.bv/packets/ISSUE-<id>/review.md`, and runs `bv post-comment review --issue <id>`.

---

## 3. Deterministic Verification & Shipping

Once review is approved:

1. **Local Test Suite:**
   ```bash
   bv verify --issue <id>
   ```
2. **Pre-push Hygiene & Secret Gate:**
   ```bash
   bv prepush --issue <id>
   ```
3. **Pre-push E2E Browser Test (Tailscale / Local):**
   - Run Playwright / Chrome DevTools MCP against local or Tailscale preview URL before shipping code to GitHub.
   - Verify core user journeys affected by the changes.
4. **Ship Branch & Create/Update PR:**
   ```bash
   bv ship --push --message "feat(issue-<id>): <summary>" --issue <id>
   ```
5. **Monitor GitHub Actions CI:**
   ```bash
   bv watch-ci
   ```
6. **Verify Live Deployment & User Confirmation Checkpoint:**
   ```bash
   bv verify-prod
   ```
   - **Mandatory User Confirmation:** Ask the user if they want to run an automated browser verification test (Playwright / Chrome DevTools) on live or Tailscale preview before closing out the issue.
7. **Close Issue & Release Locks:**
   ```bash
   bv close-issue --issue <id>
   ```

---

## 4. Alternative CLI Execution

If the user requests fully automated or headless execution:
```bash
bv run-issue <id> --deep-review
```
