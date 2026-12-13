//! Run the production Discord renderers for the unchanged TypeScript contract cases.
#![allow(dead_code)]
use anyhow::{Result, bail};
use omp_gateway::adapter::EffectError;
use serde::Deserialize;
use serde_json::json;

type Effect<T> = std::result::Result<T, EffectError>;
#[path = "../src/discord/embeds.rs"]
mod embeds;
#[path = "../src/discord/markdown.rs"]
mod markdown;
#[path = "../src/discord/model.rs"]
mod model;

#[derive(Deserialize)]
struct Request {
    operation: String,
    text: String,
    budget: Option<usize>,
}

fn main() -> Result<()> {
    let request: Request = serde_json::from_reader(std::io::stdin().lock())?;
    let result = match request.operation.as_str() {
        "markdown" => {
            json!(markdown::render(&request.text, request.budget.unwrap_or(usize::MAX)).text)
        }
        "cards" => {
            let (text, embeds) = embeds::extract(&request.text);
            json!({"text":text,"embeds":embeds})
        }
        _ => bail!("Unknown Discord renderer fixture operation"),
    };
    serde_json::to_writer(std::io::stdout().lock(), &result)?;
    Ok(())
}
