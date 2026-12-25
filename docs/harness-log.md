# Harness Log

## Harness: Code

**Goal:** Route qualifying code work through a small, threshold-based sub-agent workflow.

**Trigger:** For code work spanning 3+ independent units or 10+ files, use the `code-orchestrator` skill. Smaller coupled changes may stay inline.

**Change History:**

| Date | Change | Scope | Reason |
|------|--------|-------|--------|
| 2026-08-05 | Initial setup | all | - |
| 2026-12-25 | Stop requiring `backlog.md`; remove `reconcile-harness.py`; test the harness check | validator, sweep, docs | The queue moved to GitHub issues (#35), so the check always failed (#55) |
