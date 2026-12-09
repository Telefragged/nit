---
name: api-design
description: >
  How to design and review an API, which is anything that someone can
  rely on, such as the public items of a library, an HTTP route, a wire
  format or the flags of a command. Load it before you add, change or
  review one.
---

# API design

An API is anything that someone can rely on. Most APIs are easy to identify: the public items of a library, an HTTP route with its request and response, a wire format or a file format, the subcommands and flags of a command. The people and programs that rely on an API are its consumers.

Consumers do not see the implementation, and each item that they do see is expensive to change later. So judge an API only from what consumers see: the rustdoc output, the OpenAPI document, the `--help` text. Write the code of a consumer before you write the API.

A small surface comes first. The other rules follow from it.

## 1. A small surface

The API does what its consumers need and nothing more. It shows the problem that it solves, and it hides how it solves that problem. A detail of the implementation is part of the surface only when consumers cannot use the API correctly without it.

These signs indicate a surface that is too large:

- An item that only the tests or the implementation use. A seam for the tests belongs with the tests.
- An item for a need that no consumer has today.
- Two ways to do one task.
- A name that specifies the mechanism and not the problem: `SqliteSessions` where consumers need `Sessions`.
- A trait or a type parameter that has one implementation outside the tests.
- A value that consumers get only to pass it to a later call, such as an internal id.
- A field, a parameter or an error that exists because the storage has it: a row id, a table name, a retry count.

## 2. Correct use is the easy use

The obvious call gives the correct result, and a wrong call is hard to write. This follows from a small surface: each option and each pattern that can fail is something that a consumer selects at some time. Remove the possibility. A warning in the documentation does not remove it.

These signs indicate an API that consumers can use wrongly:

- Two calls that are correct in one order only. Make them one call, or let the first call return the value that has the second.
- Options that conflict, or an option that has an effect only together with another one. Replace them with one choice: an `enum`, a subcommand, a separate route.
- A parameter that changes what the call returns. That is two functions, or two routes.
- A step that consumers must remember, such as to check a status, to close, or to release. Do the step in the API, or let the return type require it.
- A default that is the unsafe choice, or one that consumers often change.
- An input that the API accepts and fails on later. Reject the input at the first call.

In Rust, put the correct use in the types, so that a wrong call does not compile: an `enum` in place of options that conflict, a constructor that validates, a guard or a typestate in place of a required order. The `rust-types` skill has these tools.

## 3. Documentation is part of the design

Consumers read the documentation before they call the API, so its quality is part of the quality of the API. The documentation of an API contains three things:

1. **The expected use.** What the item is for and how consumers call it, with an example when the signature does not show the call.
2. **The guarantees.** What consumers can rely on, what they must provide, and what each error tells them.
3. **The behavior that is not obvious.**

Behavior that is not obvious is a defect of the design before it is a subject for the documentation. First try to change the API so that the behavior is obvious or impossible, by rules 1 and 2. Document only what remains.

**Each fact has one place: the item that it concerns.** A guarantee is on the type or the function that provides it. A requirement of one call, such as a call that blocks, is on that function. The same applies to a route, a field and a flag. The overview of a library, a service or a command tells the reader what it does, in a few sentences, and leaves the rest to the items. A fact in two places drifts, and so does an account of how the present consumers call the API, because it repeats their code.

**It has what a reader needs to call the item, and nothing more.** It contains no detail of the implementation: no storage, no internal step, no data structure. Test each sentence this way: if a change to the implementation that keeps the behavior makes the sentence false, delete the sentence. A long text is a sign that it contains internals, repeats another place, or describes behavior that the API can make obvious.

Write for a reader who has no context, and point to the place that gives the context. Use the names of the API for its actions: the verb for a call to `post` is "post".
