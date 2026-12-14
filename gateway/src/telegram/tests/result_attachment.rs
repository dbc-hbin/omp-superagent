use super::*;

pub(super) struct Upload {
    pub name: String,
    pub bytes: Vec<u8>,
    pub fields: HashMap<String, String>,
}

pub(super) async fn document(State(remote): State<Remote>, mut body: axum::extract::Multipart) -> Response {
    let mut fields = HashMap::new();
    let mut file = None;
    while let Some(field) = body.next_field().await.unwrap() {
        let key = field.name().unwrap().to_owned();
        if let Some(name) = field.file_name().map(str::to_owned) {
            assert!(file.replace((key, name, field.bytes().await.unwrap().to_vec())).is_none());
        } else { fields.insert(key, field.text().await.unwrap()); }
    }
    let (key, name, bytes) = file.expect("uploaded file");
    assert!(key == "document" || fields.get("document") == Some(&format!("attach://{key}")));
    let size = bytes.len();
    remote.uploads.lock().unwrap().push(Upload { name: name.clone(), bytes, fields });
    Json(json!({"ok":true,"result":{
        "message_id":303, "date":100, "chat":group(), "message_thread_id":7,
        "from":{"id":900,"is_bot":true},
        "document":{"file_name":name,"file_size":size,"file_id":"fixture-document","file_unique_id":"fixture-unique"}
    }})).into_response()
}

#[tokio::test]
async fn result_attachment_is_a_native_document_in_the_original_forum_thread() -> Result<()> {
    let fixture = Fixture::start().await?;
    let output = json!({"id":"result-file","route":route(),"text":""});
    let file = crate::result_attachment::VerifiedResultAttachment {
        name: "result.bin".to_owned(), bytes: b"\0BC\n".to_vec(),
    };
    let remote = fixture.hub.send_result_attachment(&output, file).await.map_err(|error| {
        anyhow::anyhow!("Telegram native output failed: {}", error.message)
    })?;
    assert_eq!(remote, "303");
    let uploads = fixture.remote.uploads.lock().unwrap();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].name, "result.bin");
    assert_eq!(uploads[0].bytes, b"\0BC\n");
    for (key, value) in [("chat_id", "-100"), ("message_thread_id", "7"), ("allow_paid_broadcast", "false")] {
        assert_eq!(uploads[0].fields.get(key).map(String::as_str), Some(value));
    }
    drop(uploads);
    fixture.hub.stop().await?;
    Ok(())
}
