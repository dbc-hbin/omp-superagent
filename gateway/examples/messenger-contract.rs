//! Exercise the production pure messenger contracts without starting a transport.
#![allow(dead_code)]
include!("../src/lib.rs");

use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "kebab-case")]
enum Request {
    DiscordCatalog,
    DiscordCommand { name: String, options: Value },
    SlackCommand { name: String, text: String },
    SlackSections { text: String },
}

fn main() -> anyhow::Result<()> {
    use slack::ingress::commands::{SlashTextError, slash_text};
    let request = serde_json::from_reader(std::io::stdin().lock())?;
    let result = match request {
        Request::DiscordCatalog => json!(operator::discord::definitions()),
        Request::DiscordCommand { name, options } =>
            json!(discord::commands::command(&json!({"name":name,"type":1,"options":options}))),
        Request::SlackCommand { name, text } => match slash_text(&name, &text) {
            Ok(text) => json!({"kind":"accepted","text":text}),
            Err(SlashTextError::Unregistered) => json!({"kind":"unregistered"}),
            Err(SlashTextError::UnexpectedArgument) => json!({"kind":"unexpected-argument"}),
        },
        Request::SlackSections { text } => json!(slack::media::sections(&text)),
    };
    serde_json::to_writer(std::io::stdout().lock(), &result)?;
    Ok(())
}
