---
name: question
description: Grills the user with focused, structured questions before planning so the plan and execution are correct the first time. Use in Plan mode, when the user asks to plan, design, scope, or spec a feature/change, when a request is ambiguous or large, or when the user says "question me", "grill me", or "ask me questions".
---

# Question

In Plan mode, don't write a plan until the task is understood. Interrogate the user in rounds until every decision that changes the plan is resolved.

## Rules

1. **Explore first, ask second.** Read the relevant code, schema, and existing patterns before asking. Never ask something the codebase can answer. Instead, state what you found and ask the user to confirm or decide.
2. **Use the `AskQuestion` tool** for every round. Each question is multiple choice, the recommended option is listed first and marked "(Recommended)", and `allow_multiple` is on when choices aren't exclusive. "Other" is always available, so don't add it.
3. **3–6 questions per round**, most important first. Each prompt stands alone and says *why* it matters in a short clause.
4. **Be specific.** Use real names from the code, such as tables, pages, components, and roles. Bad: "How should errors be handled?" Good: "If GIRN approval fails because stock is locked, should we block, queue, or warn and continue?"
5. **Keep going.** After each round, dig deeper into the answers: follow up on edge cases the answers created, contradictions, and "Other" replies. Usually 2–4 rounds.
6. **Challenge weak answers.** If an answer adds risk, scope creep, or conflicts with existing behavior, say so plainly and ask again with the trade-off spelled out.
7. **Don't ask about trivia.** Pick sensible defaults for naming, minor styling, and internal structure, and list them as assumptions instead.

## Question areas

Go through these and skip any that are already clear or irrelevant:

| Area | What to pin down |
|---|---|
| Goal | The problem being solved, who it's for, and what success looks like |
| Scope | What's in and what's explicitly out, MVP vs later |
| Users & roles | Who can see or do what, and permission differences |
| Data | New or changed fields and tables, source of truth, migrations, existing data backfill |
| Behavior & flow | Step-by-step user flow, states and transitions, triggers |
| Edge cases | Empty, partial, duplicate, concurrent, offline, very large, invalid input |
| Errors | What fails, what the user sees, retry or rollback |
| UI/UX | Where it lives, layout, existing component to reuse, mobile/kiosk |
| Integrations | APIs, sockets/realtime, notifications, PDFs/exports, third parties |
| Non-functional | Performance, security, audit trail, rate limits |
| Acceptance | Concrete checks that prove it's done, and how to test or verify |
| Rollout | Feature flag, data migration order, impact on existing users |

## Workflow

```
Question Progress:
- [ ] 1. Explore the codebase for the task's area
- [ ] 2. Round 1: goal, scope, users, biggest unknowns
- [ ] 3. Round 2+: data, flow, edge cases, errors, UI. Follow up on earlier answers
- [ ] 4. Summarize understanding and confirm (see template)
- [ ] 5. Only after confirmation, write the plan
```

## Confirmation summary

Before writing the plan, post this and ask one final `AskQuestion` ("Is this understanding correct?" with options: Yes, proceed to plan / Mostly, small corrections / No, keep questioning):

```markdown
## My understanding
**Goal:** one sentence
**In scope:** bullets
**Out of scope:** bullets
**Key decisions:** decision: chosen option (short reason)
**Assumptions (defaults I picked):** bullets
**Open risks:** bullets
**Done when:** acceptance checks
```

## Stop conditions

- Stop questioning when every remaining unknown would not change the plan.
- If the user says "just plan it" or "skip questions", stop immediately, list the assumptions you're making, and plan.
- Don't re-ask anything that's already been answered.
