use super::*;
use serde_json::json;

fn event(number: u32, text: &str) -> Value {
    json!({"kind":"message", "input":{
        "id":format!("telegram:fixture:{number}:original"), "messageId":number.to_string(),
        "route":{"platform":"telegram", "accountId":"71", "authorityId":"42",
            "guildId":null, "channelId":"99", "threadId":null},
        "receivedAt":1, "text":text, "attachments":[]
    }})
}

#[test]
fn an_admitted_close_stays_pending_across_preclaim_contention() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let close = event(100, "/repair close");
    assert!(store.admit_repair(&close)?);
    let mut considered = 0;

    let mut outside = Connection::open(root.path().join("coordination.sqlite"))?;
    let blocker = outside.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let error = store.claim_repair_after(&mut considered).unwrap_err();
    assert!(Store::repair_claim_contended(&error));
    assert!(matches!(error.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::SqliteFailure(error, _)) if error.code == ErrorCode::DatabaseBusy));
    blocker.rollback()?;

    // A concurrent Gateway use of the shared connection is not an empty queue either.
    let db = store.db()?;
    assert!(Store::repair_claim_contended(&store.claim_repair_after(&mut considered).unwrap_err()));
    drop(db);
    assert_eq!(store.claim_repair_after(&mut considered)?, Some(close["input"].clone()));
    assert!(store.claim_repair_after(&mut considered)?.is_none());
    Ok(())
}

#[test]
fn failed_commit_does_not_dispatch_the_attempt_after_continuing_the_reader() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path())?;
    let first = event(100, "/repair close");
    let next = event(101, "/repair");
    assert!(store.admit_repair(&first)?);
    assert!(store.admit_repair(&next)?);
    store.db()?.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TEMP TABLE expected(id INTEGER PRIMARY KEY);
         CREATE TEMP TABLE checked(id INTEGER REFERENCES expected(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TEMP TRIGGER reject_claim AFTER UPDATE OF attempted_at ON main.gateway_events
         BEGIN INSERT INTO checked VALUES (1); END;",
    )?;
    let mut considered = 0;
    let error = store.claim_repair_after(&mut considered).unwrap_err();
    assert!(!Store::repair_claim_contended(&error));
    assert!(matches!(error.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::SqliteFailure(error, _)) if error.code == ErrorCode::ConstraintViolation));
    store.db()?.execute_batch("DROP TRIGGER reject_claim")?;
    // SQLite rolled the unsuccessful commit back. Even if the attempt looks
    // untouched on disk, this live reader must not dispatch the old source.
    assert_eq!(store.db()?.query_row(
        "SELECT attempted_at FROM gateway_events WHERE identity=?",
        [format!("message:{}", first["input"]["id"].as_str().unwrap())],
        |row| row.get::<_, Option<i64>>(0),
    )?, None);
    assert_eq!(store.claim_repair_after(&mut considered)?, Some(next["input"].clone()));
    assert!(store.claim_repair_after(&mut considered)?.is_none());
    drop(store);
    assert!(Store::open(root.path())?.claim_repair_after(&mut 0)?.is_none());
    Ok(())
}
