use super::*;

fn actions(card: &Value) -> &Value {
    card["blocks"]
        .as_array()
        .expect("posted Block Kit message")
        .iter()
        .find(|block| block["type"] == "actions")
        .expect("picker controls")
}

fn picker_action(envelope: &str, card: &Value, action: Value) -> Value {
    json!({
        "type": "interactive", "envelope_id": envelope,
        "payload": {
            "type": "block_actions", "api_app_id": "ALOCAL",
            "team": {"id": "TLOCAL"}, "user": {"id": "UOWNER"},
            "channel": {"id": card["channel"]},
            "container": {
                "type": "message", "channel_id": card["channel"],
                "message_ts": card["ts"], "is_ephemeral": false,
            },
            "message": card,
            "actions": [action],
        },
    })
}

#[tokio::test]
async fn slack_model_picker_selects_an_exact_bound_lane() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    fixture.hub.ready.send(true).expect("open readiness");
    let route = json!({
        "platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001",
    });
    let remote = fixture.hub.effect("send", &[json!({
        "id":"lane-model-menu","route":route,"text":"Choose a model",
        "picker":{"kind":"model","expiresAt":crate::store::now().unwrap()+300_000,
            "groups":[{"label":"Provider","options":["provider/first","provider/second"]}],
            "modelTargets":{"lane":{"id":"bound-lane","current":"provider/first"}}},
    })]).await.expect("post scoped menu");
    fixture.called("chat.postMessage").await;
    let mut card = fixture.state.card.lock().await.clone();
    let actions = actions(&card);
    let target = &actions["elements"][0];
    assert_eq!(target["options"][1]["value"], "lane");
    let choice = picker_action("target", &card, json!({
        "type":"static_select","block_id":actions["block_id"],
        "action_id":target["action_id"],"selected_option":target["options"][1],
    }));
    send(&mut peer, choice).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"target","payload":{}}));
    card["blocks"] = fixture.called("chat.update").await["blocks"].clone();
    // Use the options dropdown rather than the still-visible target dropdown.
    let menu_choice = |envelope: &str, card: &Value, value: usize| {
        let block = self::actions(card);
        let select = &block["elements"][1];
        picker_action(envelope, card, json!({
            "type":"static_select","block_id":block["block_id"],
            "action_id":select["action_id"],"selected_option":select["options"][value],
        }))
    };
    send(&mut peer, menu_choice("provider", &card, 0)).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"provider","payload":{}}));
    card["blocks"] = fixture.called("chat.update").await["blocks"].clone();
    assert_eq!(fixture.store.pending().unwrap(), 0);
    send(&mut peer, menu_choice("model", &card, 1)).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"model","payload":{}}));
    let admitted = fixture.store.next(None).unwrap().expect("admitted model selection");
    assert_eq!(admitted.event["input"]["route"], route);
    assert_eq!(admitted.event["input"]["pickerSelection"], json!({
        "outputId":"lane-model-menu","cardId":remote,"group":0,"option":1,"target":"lane",
    }));
    fixture.hub.stop().await.expect("stop Slack adapter");
}
