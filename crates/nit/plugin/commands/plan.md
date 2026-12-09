---
name: plan
description: Plan a change in nit before its code exists. Use it for a new feature, a refactor, a change to an API, several viable approaches, or requirements that you can only define after you explore the code. You research read-only and write the plan as a nit document, with each open question as a thread on the text that it concerns. Whoever implements the plan records each deviation in the document with a thread.
disallowed-tools: AskUserQuestion, EnterPlanMode, ExitPlanMode
---

# /nit:plan: the plan is a document

A plan is a nit document. Reviewers edit it and comment on it in the browser, and you answer there. You research read-only and write the complete plan. Each question for the user becomes a thread on the document. The **`document`** skill has the commands for a document.

## When this applies

Use `/nit:plan` when a review of the approach, before the code exists, prevents a rewrite:

- a new feature, or a change to existing behavior
- a change to an API
- several plausible approaches and no clear best one (if each is worth building, use `/nit:fork`)
- an architectural decision, or a change in more than a few files
- requirements that you can only define after you explore the code

Skip it for a one-line or obvious fix, and for a task that the user specified in detail. Pure research, such as "find where X happens", gets an answer and no plan.

## 1. Research, read-only

Read widely, learn the existing patterns and architecture, and select an approach.

## 2. Write the plan as a document

```sh
nit doc new --title "Refresh token rotation" -F plan.md   # prints the number and the URL
```

Give the user the URL. Write the text as the final proposal, complete and with one reading. Put in it what reviewers decide on:

- the approach
- each interface that the change adds or alters, in the form that its users see: signatures, routes, flags
- the behavior that those users can rely on
- what the change excludes

Leave the internals to the code.

The plan is the specification of the implementation. An interface in the plan is complete: the implementation exposes that interface and nothing more. A guarantee in the plan is behavior that the implementation provides and that a test can observe.

## 3. Put each question on the text that it concerns

An assumption, an open choice or a gap becomes a thread on the sentence that contains it. Write that sentence as your recommendation. Put the question, the other options and your reason in the comment, and leave the thread open.

```sh
nit doc comment 7 --on "keeps the response shape of today" -F question.md
```

Do not collect the questions in a section at the end of the plan. A reviewer who answers a question there does not have the text that the question is about.

## 4. End the turn

End the turn. Reviewers edit the document, comment on it and send it, and the watch that the plugin starts delivers their edits and comments as a message.

## 5. Answer each delivery

For each delivery:

- An edit by a reviewer is a decision. Keep it, and change the rest of the text to agree with it.
- Answer each open thread. Change the text first, then reply. Resolve the thread when its point is in the text, and leave it open when reviewers must decide.

## 6. Keep the document true

The facts can change during the implementation: a signature does not compile, the code needs a rule that the plan lacks, a guarantee costs more than the plan assumed. When the implementation differs from the plan, whoever implements it does both of these, in the same turn as the code:

1. Edit the document, so that it describes the implementation as it is.
2. Start a thread on the edited text. The comment contains what the plan specified, what the implementation does, and why. Leave the thread open.

```sh
nit doc edit 7 --old "returns the stored notices" -F new-text.md
nit doc comment 7 --on "returns a stream of notices" -F deviation.md
```

The thread shows reviewers each difference from the text that they reviewed. An addition is a deviation too: a public item, a route, a flag or a rule that the plan lacks.

Below the text that a pushed change implements, add a reference to that change (the `document` skill, **References**).
