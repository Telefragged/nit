use ts_rs::{Config, TS};

#[test]
fn write_wire_types() {
    let Some(path) = std::env::var_os("TYPES_GEN_OUT") else {
        return;
    };
    let config = Config::from_env();
    let mut out = String::from(
        "// @generated from crates/nit-document by `nix run .#gen-types` — DO NOT EDIT.\n\
         // Change the Rust types, then regenerate.\n\n\
         import type {\n  AttachmentHash,\n  ChangeNumber,\n  RevisionNumber,\n  Side,\n  Tags,\n  Thread,\n  Writer,\n} from \"./types.gen\";\n\n",
    );
    macro_rules! emit {
        ($($t:ty),* $(,)?) => {$({
            if let Some(docs) = <$t as TS>::docs() {
                out.push_str(&docs);
            }
            out.push_str("export ");
            out.push_str(&<$t as TS>::decl(&config));
            out.push_str("\n\n");
        })*};
    }
    emit!(
        crate::Reference,
        crate::LineRange,
        crate::PlacedReference,
        crate::Version,
        crate::Run,
        crate::ThreadId,
        crate::TextPosition,
        crate::TextRange,
        crate::ThreadAnchor,
        crate::wire::DocumentNumber,
        crate::wire::CreateDocument,
        crate::wire::DocumentSummary,
        crate::wire::DocumentList,
        crate::wire::DocumentQuery,
        crate::wire::DocumentSubscription,
        crate::wire::DocumentSent,
    );
    out.push_str(
        "/**\n * A thread of a document (`DocumentThread`).\n */\n\
         export type DocumentThread = Thread<ThreadId, ThreadAnchor>;\n",
    );
    std::fs::write(path, out).expect("write document.gen.ts");
}
