---
name: rust-types
description: >
  How Rust code uses types and ownership to remove the states in which
  a defect can occur. Load it before you write or review Rust, for
  internal code and for an API.
---

# Types and ownership remove states

Each state that a component can be in is a state that some code must handle correctly. Most defects are a state that no code handled, or a change of state that no rule permits. Rust has a rich type system and an ownership system. Use both to make the set of states of a component as small as possible. A state that the types cannot express needs no check, no error and no test, and no defect can produce it.

This applies to all Rust code. The internal state of a component comes first, because most of the code and most of the defects are there. It applies to an API too, where the same tools cause a wrong call to fail at compile time.

## Tools

| Problem                                            | Tool                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A value has different data in different states     | A sum type: an `enum` with one variant per state, and in each variant only the data of that state. Not a `struct` of `Option` fields and flags.  |
| An input can be invalid                            | Validate one time, at construction, and return a type that only the constructor builds. Later functions take that type and return no such error. |
| A resource needs a release, or a step needs an end | A guard type. The constructor acquires, `Drop` releases, and the operations that need the resource are methods of the guard.                     |
| Operations have a required order                   | Typestate. Each step takes `self` by value and returns the type that has the next step.                                                          |
| A value has one use                                | A method that takes `self` by value.                                                                                                             |
| A primitive has a meaning                          | A newtype that has only the operations of that meaning.                                                                                          |

These signs indicate a state that the types can remove:

- A field that is valid only in some states.
- Boolean flags whose combinations are not all valid.
- The same check at several call sites, or a check far from the place that produced the value.
- An `unwrap`, an `expect` or an `unreachable!` with a reason why the case cannot occur.
- A function that is correct only after another function ran.
- A comment that instructs the caller to close, release or unlock.

<example type="a struct of flags, then a sum type">

```rust
// BAD: the four fields have sixteen combinations, and four of them are valid.
struct Upload {
    started: bool,
    finished: bool,
    bytes_written: Option<u64>,
    error: Option<WriteError>,
}
```

```rust
// GOOD: one variant per state, and each variant has only the data of its state.
enum Upload {
    Pending,
    Writing { bytes_written: u64 },
    Finished { bytes_written: u64 },
    Failed { bytes_written: u64, error: WriteError },
}
```

</example>

<example type="a call order as a convention, then in the types">

```rust
// BAD: a caller can send before `begin`, omit `commit`, or commit two times.
impl Mailer {
    pub fn begin(&mut self) { /* ... */ }
    pub fn send(&mut self, message: Message) -> Result<(), SendError> { /* ... */ }
    pub fn commit(&mut self) -> Result<(), SendError> { /* ... */ }
}
```

```rust
// GOOD: `send` exists only on a `Batch`, `commit` consumes the `Batch`,
// and a `Batch` that is dropped sends nothing.
impl Mailer {
    pub fn batch(&mut self) -> Batch<'_> { /* ... */ }
}

impl Batch<'_> {
    pub fn send(&mut self, message: Message) { /* ... */ }
    pub fn commit(self) -> Result<(), SendError> { /* ... */ }
}
```

</example>

## Ownership makes the efficient form safe

In many languages, a function that changes its argument, or that returns a reference into its own data, can cause a defect far from the call. So code in those languages copies. In Rust the compiler rejects the uses that are not safe, and the copy protects nothing. Prefer these forms:

- A function that takes `&mut` and changes the value in place, not one that returns a changed copy.
- A parameter that borrows (`&str`, `&[T]`, `&T`) when the function only reads the value. A parameter that takes ownership (`T`) when the function keeps the value, so that the caller decides whether to clone.
- A return value that borrows from `self`, or an iterator, not a new `Vec` or `String`.
