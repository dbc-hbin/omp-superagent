use std::sync::LazyLock;

use rusqlite::{Connection, OptionalExtension};

use super::EventRow;

static RANK: LazyLock<String> = LazyLock::new(|| {
    include_str!("recovery_rank.sql").replace(
        "{whitespace}",
        // ECMAScript WhiteSpace and LineTerminator, matching js_trim.
        include_str!("recovery_whitespace.sql").trim(),
    )
});

pub(in crate::store) fn upgrade(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(&include_str!("recovery_upgrade.sql").replace("{rank}", &RANK))
}

pub(in crate::store) static NEXT: LazyLock<String> =
    LazyLock::new(|| include_str!("recovery_next.sql").replace("{rank}", &RANK));

pub(in crate::store) static PENDING_BARRIER: LazyLock<String> = LazyLock::new(|| {
    let rank = RANK.as_str();
    format!(
        "SELECT json_extract(data,'$.barrier') FROM gateway_events INDEXED BY gateway_events_recovery_v2
         WHERE delivered_at IS NULL AND ({rank}) IS NOT NULL AND ({rank})=0
           AND json_type(data,'$.barrier')='text'
         ORDER BY sequence LIMIT 1"
    )
});

pub(super) fn next(db: &Connection) -> rusqlite::Result<Option<EventRow>> {
    // Resolve the head and any quarantine exception in one snapshot. Only
    // the chosen row is fetched: barriers first, then controls, then the head.
    db.prepare_cached(&NEXT)?
        .query_row([], |row| row.try_into())
        .optional()
}
