# Subsystems

A subsystem is a part of nit that has a concept and a state of its own, such as documents. Each subsystem is a crate. Build that crate like a service inside the one nit process: it owns everything about its concept, and the rest of nit uses it only through its public API.

A subsystem that follows these rules is easy to test alone, easy for other crates to test against, and easy to remove.

1. **The crate owns its concept.** The types, the rules, the storage and the HTTP routes of the concept are in the crate of the subsystem. `crates/nit` composes the subsystems: it starts the server, merges their routes, and gives each one what it needs to start. A new dependency of the crate is not a cost. Code for the concept in `crates/nit` is.
2. **The state is separate.** A subsystem stores its state in tables or in a database file of its own, and only its crate reads and writes them.
3. **Dependencies point away from `crates/nit`.** A subsystem depends on `nit-types` and on the public API of other subsystems. When it needs behavior from its users, it defines a trait, and the crate that owns the concept behind that behavior implements the trait.
4. **The public API is small.** `cargo doc` for the crate shows only what other crates call. Load the `api-design` skill before you write it.
5. **The tests use the public API.** They are in `tests/<subject>/` of the crate, and they run with no server.

To check the boundary, list what a removal of the subsystem deletes. The list is the crate, the line that merges its routes, and the calls to its API. A longer list is a sign that the concept is in more than one place.
