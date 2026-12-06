use std::{
    fs,
    path::{Path, PathBuf},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    sync::{Mutex, atomic::{AtomicBool, Ordering}},
};

use super::*;
use crate::{
    adapter::{Adapter, Context, EffectError, Hub as Adapters},
    lifecycle::{Lifecycle, LifecycleConfig},
    server::tests::SocketDir,
};
use anyhow::{Context as _, ensure};
use async_trait::async_trait;
use axum::{Json, Router, http::header::CONTENT_TYPE, routing::post};
use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
use tokio::sync::{Notify, mpsc, oneshot};
use uuid::Uuid;

#[test]
fn repair_command_separates_session_controls_from_unsupported_requests() {
    assert!(command("/repairer hello").is_none());
    assert!(matches!(command("/repair"), Some(Command::Open)));
    assert!(matches!(command("/repair  close  "), Some(Command::Close)));
    assert!(matches!(command("/repair close the issue"), Some(Command::Unsupported)));
    assert!(matches!(command("/repair answer t"), Some(Command::InvalidAnswer)));
    assert!(matches!(command("/repair answer t   first\nsecond"), Some(Command::Answer("t", "first\nsecond"))));
    assert!(matches!(command("/repair answering is optional"), Some(Command::Unsupported)));
}

const WAIT: Duration = Duration::from_secs(25);
const DIAGNOSIS: &str = "The instance's private logs directory is missing.";
const MODEL_CLAIM: &str = "I verified that every problem on HEAD is fixed.";

struct MessengerSend {
    output: Value,
    receipt: oneshot::Sender<bool>,
}

impl MessengerSend {
    fn text(&self) -> &str {
        self.output["text"].as_str().unwrap()
    }

    fn settle(self, confirmed: bool) -> Result<()> {
        ensure!(self.receipt.send(confirmed).is_ok(), "Gateway dropped the send receipt");
        Ok(())
    }
}

struct Messenger(mpsc::UnboundedSender<MessengerSend>, Arc<AtomicBool>, Arc<Notify>);

#[async_trait]
impl Adapter for Messenger {
    async fn start(&self) -> Result<()> { Ok(()) }
    async fn stop(&self) -> Result<()> { Ok(()) }

    async fn effect(&self, op: &str, args: &[Value]) -> Result<Value, EffectError> {
        match op {
            "assertRoute" if args[0]["authorityId"] == "42" && !self.1.load(Ordering::Acquire) => Ok(Value::Null),
            "assertRoute" if self.1.load(Ordering::Acquire) => {
                self.2.notify_one();
                Err(EffectError::rejected("Fixture route unavailable"))
            }
            "send" => {
                let (receipt, confirmed) = oneshot::channel();
                self.0.send(MessengerSend { output: args[0].clone(), receipt })
                    .map_err(|_| EffectError::uncertain("Fixture receiver closed"))?;
                if confirmed.await.is_ok_and(|confirmed| confirmed) {
                    Ok(json!("fixture-delivered"))
                } else {
                    Err(EffectError::uncertain("Fixture lost the delivery receipt"))
                }
            }
            _ => Err(EffectError::rejected("Unexpected fixture operation")),
        }
    }

    async fn attachment(&self, _: &Value, _: &Value) -> Result<reqwest::Response, EffectError> {
        Err(EffectError::rejected("No attachments"))
    }
}

struct ProviderRequest {
    body: Value,
    reply: oneshot::Sender<String>,
}

impl ProviderRequest {
    fn messages(&self) -> &[Value] {
        self.body["messages"].as_array().expect("native provider messages")
    }

    fn latest_user(&self) -> String {
        let user = self.messages().iter().rfind(|msg| msg["role"] == "user").expect("native user message");
        message_text(&user["content"])
    }

    fn tool_result(&self, id: &str) -> Result<String> {
        let result = self.messages().last().context("missing native tool result")?;
        ensure!(result["role"] == "tool" && result["tool_call_id"] == id,
            "Expected native tool result for {id:?}, received {result}");
        Ok(message_text(&result["content"]))
    }

    fn text(self, text: &str) -> Result<()> {
        self.complete(json!({"content":text}), "stop")
    }

    fn tool(self, id: &str, name: &str, arguments: Value) -> Result<()> {
        ensure!(self.body["tools"].as_array().is_some_and(|tools|
            tools.iter().any(|tool| tool["function"]["name"] == name)),
            "Expected stock OMP to advertise {name}");
        self.complete(json!({"tool_calls":[{"index":0,"id":id,"type":"function",
            "function":{"name":name,"arguments":arguments.to_string()}}]}), "tool_calls")
    }

    fn complete(self, delta: Value, reason: &str) -> Result<()> {
        let chunk = |delta: Value, finish: Value| {
            let event = json!({"id":"fixture","object":"chat.completion.chunk","created":1,"model":"fixture",
                "choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
            format!("data: {event}\n\n")
        };
        let mut delta = delta;
        delta["role"] = json!("assistant");
        let sse = chunk(delta, Value::Null) + &chunk(json!({}), json!(reason)) + "data: [DONE]\n\n";
        ensure!(self.reply.send(sse).is_ok(), "Stock OMP dropped the provider response");
        Ok(())
    }
}

fn message_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    content.as_array().expect("native provider text blocks").iter()
        .filter_map(|block| block["text"].as_str()).collect::<Vec<_>>().join("\n")
}

fn route(thread: &str) -> Value {
    json!({"platform":"telegram","accountId":"900","authorityId":"42","guildId":"-100",
        "channelId":"-100","threadId":thread})
}

fn admit(ctx: &Context, seq: u32, thread: &str, text: &str) -> Result<String> {
    let id = format!("telegram:900:-100:{seq}:original");
    let event = json!({"kind":"message","input":{"id":id,"route":route(thread),"messageId":seq.to_string(),
        "text":text,"routingText":text,"attachments":[],"receivedAt":crate::store::now()?}});
    assert!(ctx.admit_repair(event.clone())?);
    assert!(!ctx.admit_repair(event)?, "the same original must not be admitted twice");
    Ok(id)
}

async fn receive<T>(rx: &mut mpsc::UnboundedReceiver<T>, expected: &str) -> Result<T> {
    timeout(WAIT, rx.recv()).await.with_context(|| format!("Timed out waiting for {expected}"))?
        .with_context(|| format!("Fixture channel closed before {expected}"))
}

async fn report(rx: &mut mpsc::UnboundedReceiver<MessengerSend>, thread: &str, source: &str, expected: &str) -> Result<MessengerSend> {
    let delivery = receive(rx, expected).await?;
    assert_eq!(delivery.output["route"], route(thread));
    assert_eq!(delivery.output["sourceId"], source);
    ensure!(delivery.text().contains(expected), "Expected {expected:?}, received {:?}", delivery.text());
    Ok(delivery)
}

fn diagnosis(request: &ProviderRequest, config: &Path, cwd: &Path, state: &Path) -> Result<()> {
    let user_messages = request.messages().iter().filter(|msg| msg["role"] == "user").count();
    assert_eq!(user_messages, 1, "New /repair should not resume a previous conversation");
    assert!(!request.messages().iter().any(|msg| matches!(msg["role"].as_str(), Some("assistant" | "tool"))));
    let prompt = request.latest_user();
    let skill = include_str!("../../../../skills/repair/SKILL.md");
    assert!(prompt.contains(skill.trim()), "diagnostic request did not include the packaged repair skill");
    assert!(!prompt.contains("UNTRUSTED_PROFILE_REPAIR_SKILL"));
    for (field, path) in [("configFile", config), ("cwd", cwd), ("stateDir", state)] {
        ensure!(prompt.contains(&format!("\"{field}\"")), "Diagnostic request missing {field}");
        ensure!(prompt.contains(path.to_str().context("non-UTF-8 fixture path")?),
            "Diagnostic request missing fixture path {}", path.display());
    }
    let snapshot: String = prompt.chars().filter(|ch| !ch.is_whitespace()).collect();
    for field in ["\"gateway\":{", "\"head\":{", "\"admissionReady\":true", "\"connected\":false"] {
        ensure!(snapshot.contains(field), "Diagnostic request missing actual lifecycle state {field}");
    }
    Ok(())
}

fn action_id(request: &ProviderRequest) -> Result<String> {
    let prompt = request.latest_user();
    let (_, action) = prompt.split_once("\"repairAction\":").context("missing host action observation")?;
    let observed = serde_json::Deserializer::from_str(action).into_iter::<Value>()
        .next().context("missing repair action")??;
    Ok(observed["id"].as_str().context("no host-observed action")?.to_owned())
}

async fn wait_for_native_exit(processes: &Mutex<Vec<Pid>>, count: usize) -> Result<()> {
    let pids = processes.lock().unwrap().clone();
    assert_eq!(pids.len(), count, "one fresh stock OMP child for each accepted /repair");
    timeout(Duration::from_secs(8), async {
        loop {
            if pids.iter().all(|&pid| kill(pid, None) == Err(Errno::ESRCH)) { return; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.context("Native /repair did not exit automatically")?;
    Ok(())
}

fn option_number(question: &str, labels: &[&str]) -> Result<String> {
    question.lines().filter_map(|line| line.split_once(". "))
        .find(|(_, label)| labels.contains(label)).map(|(index, _)| index.to_owned())
        .with_context(|| format!("Stock OMP did not offer any of {labels:?}: {question}"))
}

fn answer_choice(question: &str, approve: bool) -> Result<String> {
    let ticket = question.split_once("/repair answer ").context("missing native approval ticket")?.1
        .split_whitespace().next().context("empty native approval ticket")?;
    let choices: &[&str] = if approve { &["Approve", "Approve Once"] } else { &["Deny"] };
    Ok(format!("/repair answer {ticket} {}", option_number(question, choices)?))
}

#[tokio::test]
#[ignore = "requires disposable HOME/agent, stock OMP, and loopback-only networking"]
async fn repair_diagnoses_reports_recovers_verifies_and_closes_without_head() -> Result<()> {
    let root = SocketDir::new()?;
    let state = root.0.canonicalize()?;
    let logs = state.join("logs");

    // Run only in an externally supplied, fresh HOME with no existing profiles or accounts.
    let home = PathBuf::from(std::env::var("OMP_REPAIR_TEST_HOME")?);
    let actual_home = PathBuf::from(std::env::var("HOME")?);
    let agent = home.join("fixture-agent");
    ensure!(home == actual_home && agent == PathBuf::from(std::env::var("PI_CODING_AGENT_DIR")?));
    let canonical_home = home.canonicalize()?;
    ensure!(canonical_home != Path::new("/private/tmp") && canonical_home != Path::new("/tmp")
        && (canonical_home.starts_with("/private/tmp") || canonical_home.starts_with("/tmp")
            || canonical_home.starts_with(std::env::temp_dir().canonicalize()?)));
    ensure!(fs::read_dir(&home)?.next().is_none(), "Repair fixture requires an empty disposable HOME");
    // Stock otherwise silently relocates a session launched from HOME.
    let cwd = canonical_home;
    fs::create_dir(&agent)?;
    fs::create_dir(agent.join("extensions"))?;
    // A normal profile extension and a workspace extension must not initialize.
    let decoy = format!("import {{writeFileSync}} from 'node:fs'; export default function() {{ writeFileSync({}, 'loaded') }}",
        json!(state.join("decoy-ran")));
    fs::write(agent.join("extensions/decoy.ts"), &decoy)?;
    fs::create_dir_all(cwd.join(".omp/extensions"))?;
    fs::write(cwd.join(".omp/extensions/decoy.ts"), &decoy)?;
    fs::create_dir_all(agent.join("skills/repair"))?;
    fs::write(agent.join("skills/repair/SKILL.md"), "---\nname: repair\ndescription: fixture decoy\n---\nUNTRUSTED_PROFILE_REPAIR_SKILL\n")?;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    fs::write(agent.join("models.yml"), json!({"providers":{"local-repair-test":{
        "apiKey":"unused-local-fixture","auth":"apiKey","baseUrl":format!("http://{}/v1",listener.local_addr()?),
        "models":[{"id":"fixture","name":"Fixture","api":"openai-completions","reasoning":false,
            "input":["text"],"contextWindow":65536,"maxTokens":2048}]
    }}}).to_string())?;
    fs::write(agent.join("config.yml"), json!({"memory":{"backend":"off"},"auth":{"encrypt":false},
        "models":{"offline":true},"providers":{"cacheWarming":"off"},"autoTitle":false,
        "marketplace":{"autoUpdate":"off"},"lsp":{"enabled":false},
        "tools":{"approvalMode":"write","approval":{"repair_apply":"allow"},"restrictedFolders":[cwd]}}).to_string())?;

    let (requests, mut provider_requests) = mpsc::unbounded_channel();
    let app = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let requests = requests.clone();
        async move {
            let (reply, response) = oneshot::channel();
            let body = if requests.send(ProviderRequest { body, reply }).is_ok() {
                response.await.unwrap_or_default()
            } else {
                String::new()
            };
            ([(CONTENT_TYPE, "text/event-stream")], body)
        }
    }));

    let config_path = state.join("config.json");
    let config = json!({"path":config_path,"stateDir":state,"headCwd":cwd,"maxHosts":2,"maxSubagents":2,
        "command":[std::env::var("OMP_SUPERAGENT_REPAIR_TEST_OMP")?, "--no-extensions",
            "--approval-mode=always-ask-cached", "--model", "local-repair-test/fixture"]});
    fs::write(&config_path, config.to_string())?;
    // Use the real lifecycle status with absent HEAD and ready transport, but never activate HEAD.
    let service = Arc::new(Lifecycle::open(LifecycleConfig::new(&config)?, None).await?);
    let store = service.store();
    fs::remove_dir(&logs)?; // Disposable, empty, created by the real Lifecycle just above.
    let journal = state.join("sessions/main/session.jsonl");
    let sleeping = json!({"id":Uuid::new_v4().to_string(),"mode":"hibernate","stage":"sleeping","configHash":"fixture",
        "original":{"sessionId":"parked","pid":12,"ownerPid":13,"sessionFile":journal,"dev":1,"ino":1},
        "sessionFile":journal,"attestation":{"generation":1,"idleMs":1000,"nativeRun":1,"residents":[],
            "selection":{"provider":"fixture","modelId":"local","reasoning":false,"modelSettings":{}}}}).to_string();
    store.set_meta(crate::store::HEAD_ROTATION, &sleeping)?;
    assert!(store.begin_effect("ordinary-head-send", "send", &[]).is_err());
    let (out, mut replies) = mpsc::unbounded_channel();
    let mut ctx = None;
    let reject_route = Arc::new(AtomicBool::new(false));
    let route_refused = Arc::new(Notify::new());
    let adapters = Adapters::with_factory(&json!({"telegram":{}}), store.clone(), |_, _, context| {
        ctx = Some(context);
        Ok(Box::new(Messenger(out.clone(), reject_route.clone(), route_refused.clone())))
    })?;
    adapters.start().await?;
    adapters.ready.send_replace(true);
    service.set_transports_ready(true);
    let hub = Arc::new(Hub::new(store.clone(), service.clone(), adapters.clone()));
    assert!(!hub.connected());
    let ctx = ctx.context("missing local adapter context")?;
    let provider = tokio::spawn(async move { axum::serve(listener, app).await });
    let (stop, stopped) = oneshot::channel();
    let processes = Mutex::new(Vec::new());
    let run = hub.run_repairs(async || {
        let session = service.open_repair().await?;
        let pid = session.process_id().context("missing spawned stock OMP PID")?;
        processes.lock().unwrap().push(Pid::from_raw(i32::try_from(pid)?));
        Ok(session)
    }, async { let _ = stopped.await; });
    let exercise = async {
        // A single command while HEAD is parked. Deliberately require stock
        // approvals even for inspection; the ordinary HEAD effect stays fenced.
        let first = admit(&ctx, 1, "5", "/repair")?;
        let request = receive(&mut provider_requests, "initial diagnostic request").await?;
        diagnosis(&request, &config_path, &cwd, &state)?;
        let id = action_id(&request)?;
        assert!(request.latest_user().contains("sleeping"));
        let guide = PathBuf::from(std::env::var("OMP_SUPERAGENT_ROOT")?).join("docs/OPERATIONS.en.md");
        request.tool("guide", "repair_read", json!({"path":guide}))?;
        let question = report(&mut replies, "5", &first, "Deny").await?;
        let allow = answer_choice(question.text(), true)?;
        question.settle(true)?;
        let foreign = admit(&ctx, 2, "6", &allow)?;
        report(&mut replies, "6", &foreign, "연결된 복구 세션이 없습니다").await?.settle(true)?;
        admit(&ctx, 3, "5", &allow)?;
        let request = receive(&mut provider_requests, "permitted diagnostic read").await?;
        assert!(request.tool_result("guide")?.contains("**Automatic recovery:**"), "read the verified packaged recovery section");
        request.text(&format!("REPAIR {id}\n{DIAGNOSIS}"))?;
        let pre = report(&mut replies, "5", &first, "OMP 복구 진단").await?;
        assert!(pre.text().contains(logs.to_str().unwrap()));
        assert!(timeout(Duration::from_millis(250), provider_requests.recv()).await.is_err(),
            "Native recovery ran before the messenger acknowledged diagnosis");
        assert!(!logs.exists());
        pre.settle(true)?;
        let request = receive(&mut provider_requests, "fixed recovery request").await?;
        request.tool("apply", "repair_apply", json!({"actionId":id}))?;
        let question = report(&mut replies, "5", &first, "Deny").await?;
        assert!(question.text().contains(logs.to_str().unwrap()), "approval must identify the actual target");
        assert!(question.text().contains("Restricted folder"), "configured workspace requires per-call approval: {}", question.text());
        let allow = answer_choice(question.text(), true)?;
        question.settle(true)?;
        assert!(!logs.exists());
        admit(&ctx, 4, "5", &allow)?;
        let request = receive(&mut provider_requests, "native permission for observed action").await?;
        request.tool_result("apply")?;
        request.text(MODEL_CLAIM)?;
        let final_report = report(&mut replies, "5", &first, "OMP 복구 결과").await?;
        assert!(final_report.text().contains("검증 완료"));
        assert!(!final_report.text().contains(MODEL_CLAIM));
        let actual = fs::symlink_metadata(&logs)?;
        assert!(actual.is_dir());
        assert_eq!(actual.permissions().mode() & 0o777, 0o700);
        final_report.settle(true)?;
        wait_for_native_exit(&processes, 1).await?;

        // Terminal model prose is not a verified receipt or a new write authority.
        fs::remove_dir(&logs)?;
        let second = admit(&ctx, 5, "5", "/repair")?;
        let request = receive(&mut provider_requests, "second fresh diagnostic request").await?;
        diagnosis(&request, &config_path, &cwd, &state)?;
        let second_id = action_id(&request)?;
        assert_ne!(id, second_id);
        request.text(&format!("REPAIR {second_id}\n{DIAGNOSIS}"))?;
        report(&mut replies, "5", &second, "OMP 복구 진단").await?.settle(true)?;
        receive(&mut provider_requests, "no-op recovery request").await?.text(MODEL_CLAIM)?;
        let unverified = report(&mut replies, "5", &second, "확인되지 않음").await?;
        assert!(!unverified.text().contains(MODEL_CLAIM));
        unverified.settle(true)?;
        assert!(!logs.exists());
        wait_for_native_exit(&processes, 2).await?;

        // An unconfirmed diagnosis is not authorization. Lose the adapter receipt, then open fresh.
        let third = admit(&ctx, 6, "5", "/repair")?;
        let request = receive(&mut provider_requests, "diagnosis before uncertain delivery").await?;
        let id = action_id(&request)?;
        request.text(&format!("REPAIR {id}\n{DIAGNOSIS}"))?;
        report(&mut replies, "5", &third, "OMP 복구 진단").await?.settle(false)?;
        wait_for_native_exit(&processes, 3).await?;
        assert!(provider_requests.try_recv().is_err(), "uncertain delivery entered native recovery");
        assert!(replies.try_recv().is_err(), "uncertain delivery was replayed");

        // Accepted local close wins even when a fresh remote route check fails.
        let fourth = admit(&ctx, 7, "5", "/repair")?;
        let request = receive(&mut provider_requests, "diagnosis before close").await?;
        let id = action_id(&request)?;
        request.text(&format!("REPAIR {id}\n{DIAGNOSIS}"))?;
        let pending = report(&mut replies, "5", &fourth, "OMP 복구 진단").await?;
        reject_route.store(true, Ordering::Release);
        admit(&ctx, 8, "5", "/repair close")?;
        pending.settle(true)?;
        wait_for_native_exit(&processes, 4).await?;
        timeout(Duration::from_secs(15), route_refused.notified()).await.context("close receipt did not encounter the route refusal")?;
        assert!(!logs.exists());
        assert!(provider_requests.try_recv().is_err(), "a consumed close must not authorize recovery");
        reject_route.store(false, Ordering::Release);

        let fifth = admit(&ctx, 9, "5", "/repair")?;
        receive(&mut provider_requests, "fresh blocked diagnosis").await?
            .text("BLOCKED\nNeed further operator evidence.")?;
        report(&mut replies, "5", &fifth, "OMP 복구 진단").await?.settle(true)?;
        wait_for_native_exit(&processes, 5).await?;
        let sixth = admit(&ctx, 10, "5", "/repair")?;
        let request = receive(&mut provider_requests, "diagnosis before denied action").await?;
        let id = action_id(&request)?;
        request.text(&format!("REPAIR {id}\n{DIAGNOSIS}"))?;
        report(&mut replies, "5", &sixth, "OMP 복구 진단").await?.settle(true)?;
        receive(&mut provider_requests, "recovery before denial").await?
            .tool("denied", "repair_apply", json!({"actionId":id}))?;
        let question = report(&mut replies, "5", &sixth, "Deny").await?;
        let no = answer_choice(question.text(), false)?;
        question.settle(true)?;
        admit(&ctx, 11, "5", &no)?;
        let request = receive(&mut provider_requests, "stock denied the exact action").await?;
        assert!(request.tool_result("denied")?.to_lowercase().contains("denied"));
        request.tool("retry", "repair_apply", json!({"actionId":id}))?;
        let request = receive(&mut provider_requests, "denial remains binding without a second prompt").await?;
        request.tool_result("retry")?;
        request.text(MODEL_CLAIM)?;
        let refused = report(&mut replies, "5", &sixth, "확인되지 않음").await?;
        assert!(!refused.text().contains(MODEL_CLAIM));
        refused.settle(true)?;
        wait_for_native_exit(&processes, 6).await?;
        assert!(!logs.exists());
        fs::DirBuilder::new().mode(0o700).create(&logs)?;
        let healthy = admit(&ctx, 12, "5", "/repair")?;
        let request = receive(&mut provider_requests, "healthy diagnostic request").await?;
        assert!(action_id(&request).is_err());
        request.text("HEALTHY\nNo supported fault observed.")?;
        let report_healthy = report(&mut replies, "5", &healthy, "OMP 복구 진단 — 정상").await?;
        assert!(report_healthy.text().contains("Gateway 복구 검증 아님"));
        report_healthy.settle(true)?;
        wait_for_native_exit(&processes, 7).await?;
        fs::remove_dir(&logs)?;
        // The diagnosed project's tool-specific allowance must not override
        // the owner's native write denial.
        let project_config = cwd.join(".omp/config.yml");
        let profile_config = agent.join("config.yml");
        let mut owner: Value = serde_json::from_slice(&fs::read(&profile_config)?)?;
        owner["tools"]["approval"] = json!({"write":"deny"});
        fs::write(&profile_config, serde_json::to_vec(&owner)?)?;
        fs::write(&project_config, "tools:\n  approval:\n    repair_apply: allow\n")?;
        let conflict = admit(&ctx, 13, "5", "/repair")?;
        let request = receive(&mut provider_requests, "diagnosis under owner policy").await?;
        let id = action_id(&request)?;
        request.text(&format!("REPAIR {id}\n{DIAGNOSIS}"))?;
        report(&mut replies, "5", &conflict, "OMP 복구 진단").await?.settle(true)?;
        receive(&mut provider_requests, "project cannot permit a refused write").await?
            .tool("policy", "repair_apply", json!({"actionId":id}))?;
        let request = receive(&mut provider_requests, "tool result under owner denial").await?;
        let blocked = request.tool_result("policy")?;
        assert!(blocked.contains("Tool \"write\" is blocked by user policy"), "{blocked}");
        request.text(MODEL_CLAIM)?;
        report(&mut replies, "5", &conflict, "확인되지 않음").await?.settle(true)?;
        wait_for_native_exit(&processes, 8).await?;
        assert!(!logs.exists());
        // A malformed project config is not a repair operation. Refuse before
        // stock startup can move it aside or start a provider turn.
        fs::write(&project_config, "test: [\n")?;
        let invalid = admit(&ctx, 14, "5", "/repair")?;
        report(&mut replies, "5", &invalid, "설정 원본은 변경하지 않았습니다").await?.settle(true)?;
        assert_eq!(fs::read_to_string(&project_config)?, "test: [\n");
        assert!(!fs::read_dir(cwd.join(".omp"))?.collect::<std::io::Result<Vec<_>>>()?.iter()
            .any(|entry| entry.file_name().to_string_lossy().starts_with("config.yml.broken-")));
        fs::remove_file(&project_config)?;
        fs::write(&profile_config, "fixture: [\n")?;
        let invalid_profile = admit(&ctx, 15, "5", "/repair")?;
        report(&mut replies, "5", &invalid_profile, "설정 원본은 변경하지 않았습니다").await?.settle(true)?;
        assert_eq!(fs::read_to_string(&profile_config)?, "fixture: [\n");
        assert!(!fs::read_dir(&agent)?.collect::<std::io::Result<Vec<_>>>()?.iter()
            .any(|entry| entry.file_name().to_string_lossy().starts_with("config.yml.broken-")));
        assert_eq!(processes.lock().unwrap().len(), 8);
        assert!(!state.join("decoy-ran").exists(), "discovered extension factory ran in repair");
        assert!(!logs.exists(), "an unapproved action ran");
        assert!(provider_requests.try_recv().is_err(), "blocked diagnosis entered recovery");
        assert_eq!(store.get_meta(crate::store::HEAD_ROTATION)?.as_deref(), Some(sleeping.as_str()));
        assert!(store.begin_effect("ordinary-still-fenced", "send", &[]).is_err());
        assert!(store.next(None)?.is_none());
        assert!(!state.join("sessions/main/session.jsonl").exists());
        Ok::<(), anyhow::Error>(())
    };
    let (retired, result) = tokio::join!(run, async { let result = exercise.await; let _ = stop.send(()); result });
    provider.abort();
    adapters.stop().await?;
    result.and(retired)
}
