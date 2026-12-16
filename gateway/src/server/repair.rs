use std::{future::{Future, pending, poll_fn}, pin::Pin, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::time::{Instant, sleep, sleep_until, timeout, timeout_at};

use super::Hub;
use crate::{
    lifecycle::repair_session::{DIALOG_TIMEOUT, RepairEvent, RepairSession, RepairStartupError, UnreapedRepair},
    store::Store,
};

const WORKFLOW_LIMIT: Duration = Duration::from_secs(600);
pub(super) const DELIVERY_LIMIT: Duration = Duration::from_secs(20);
const CLAIM_RETRY: Duration = Duration::from_millis(50);
const WORKFLOW_EXPIRED: &str = "OMP 복구 세션의 제한 시간이 지나 종료합니다. 작업은 재전송하지 않았습니다.";
const CONNECTION_ENDED: &str = "OMP 복구 세션 연결이 끝났습니다. 마지막 작업은 재전송하지 않았습니다.";
const OWNERSHIP_HELD: &str = "복구 세션 연결을 해제했지만 OMP의 종료는 확인하지 못했습니다.";
const RECOVERY_UNVERIFIED: &str = "복구 결과 — 확인되지 않음. 변경 여부를 단정하거나 작업을 재전송하지 않습니다.";

// Only the adapter's separately admitted, fresh owner commands reach this
// reader. No ordinary message, model output or HEAD approval is an input here.
struct Active {
    session: RepairSession,
    opened_at: i64,
    source: Value,
    expires: Instant,
    phase: Phase,
    delivery: Option<Delivery>,
    closing: bool,
}

impl Active {
    fn awaiting_queue_drain(&self) -> bool {
        match &self.delivery {
            Some(delivery) => delivery.receipt.is_none(),
            None => matches!(self.phase, Phase::DiagnosisQueued(_) | Phase::CorrectionSettled),
        }
    }

    fn deadline(&self) -> (Instant, Option<&'static str>) {
        let mut deadline = (self.expires, Some(WORKFLOW_EXPIRED));
        if let Some(expires) = self.session.dialog_deadline().filter(|t| *t < deadline.0) {
            deadline = (expires, Some(DIALOG_TIMEOUT));
        }
        if let Some(delivery) = self.delivery.as_ref().filter(|d| d.expires < deadline.0) {
            deadline = (delivery.expires, None);
        }
        deadline
    }
}

enum Phase { DiagnosisQueued(String), Diagnosing, Recovering, CorrectionSettled }

struct Opening {
    input: Value,
    sent: i64,
}

enum AfterDelivery { Recover, Close }

type Receipt = Pin<Box<dyn Future<Output = Result<()>> + Send>>;

struct Delivery {
    after: AfterDelivery,
    expires: Instant,
    // None means confirmed, but not yet cleared by the durable ingress queue.
    receipt: Option<Receipt>,
}

enum Step {
    Input(Result<Value>),
    Native(Result<RepairEvent>),
    Delivered(Result<()>),
    QueueDrained,
}

// Keep the native child handle if it could not be reaped. A missing
// connection is not evidence permitting a replacement session.
async fn close_active(active: &mut Option<Active>) -> Result<()> {
    let Some(current) = active.as_mut() else { return Ok(()) };
    current.closing = true;
    current.delivery.take();
    current.session.close().await?;
    *active = None;
    Ok(())
}

enum Command<'a> {
    Open,
    Unsupported,
    Answer(&'a str, &'a str),
    InvalidAnswer,
    Close,
}

fn command(text: &str) -> Option<Command<'_>> {
    let rest = text.strip_prefix("/repair")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) { return None; }
    let rest = rest.trim_start();
    Some(match rest.trim_end() {
        "" => Command::Open,
        "close" => Command::Close,
        _ if rest.split_whitespace().next() == Some("answer") => {
            let answer = rest["answer".len()..].trim_start();
            match answer.split_once(char::is_whitespace) {
                Some((id, value)) if !value.trim().is_empty() => Command::Answer(id, value.trim_start()),
                _ => Command::InvalidAnswer,
            }
        }
        _ => Command::Unsupported,
    })
}

fn prefix(input: &Value) -> &'static str {
    if input["route"]["platform"] == "slack" { "!repair" } else { "/repair" }
}

fn diagnostic_status(status: Result<Value>) -> Value {
    let Ok(status) = status else { return json!({"statusAvailable": false}); };
    let gateway = &status["gateway"];
    let head = &status["head"];
    let hibernation = head["hibernation"]["stage"].as_str().filter(|stage| matches!(
        *stage, "stopping" | "sleeping" | "starting" | "launching" | "complete" | "refused"
    ));
    let initialization = head["initialization"]["state"].as_str().filter(|state| matches!(
        *state, "checking" | "running" | "blocked" | "uncertain" | "failed" | "complete"
    ));
    json!({
        "statusAvailable": true,
        "gateway": {
            "ready": gateway["ready"].as_bool(),
            "admissionReady": gateway["admissionReady"].as_bool(),
            "stopping": gateway["stopping"].as_bool(),
            "pendingEvents": gateway["pendingEvents"].as_u64(),
        },
        "head": {
            "ready": head["ready"].as_bool(),
            "connected": head["connected"].as_bool(),
            "hasError": head.get("error").map(|error| !error.is_null()),
            "hibernationStage": hibernation,
            "initializationState": initialization,
        },
    })
}

impl Hub {
    pub(crate) async fn run_repairs(
        self: &Arc<Self>,
        open: impl AsyncFn() -> Result<RepairSession>,
        shutdown: impl Future<Output = ()>,
    ) -> Result<()> {
        tokio::pin!(shutdown);
        tokio::select! {
            biased;
            _ = &mut shutdown => return Ok(()),
            ready = self.ready() => if ready.is_err() { return Ok(()); }
        }
        let mut active: Option<Active> = None;
        let mut considered = 0;
        loop {
            let deadline = active.as_ref().filter(|v| !v.closing).map(Active::deadline);
            let request = tokio::select! {
                biased;
                _ = &mut shutdown => break,
                reason = async {
                    match deadline {
                        Some((expires, reason)) => {
                            if expires > Instant::now() { sleep_until(expires).await; }
                            reason
                        }
                        None => pending().await,
                    }
                } => {
                    tokio::select! {
                        biased;
                        _ = &mut shutdown => break,
                        () = self.end_repair(&mut active, reason) => None,
                    }
                },
                request = self.advance_repair(&mut active, &mut considered) => request,
            };
            if let Some(request) = request {
                // The native opener owns a process once spawn succeeds; keep
                // its internally bounded future alive if shutdown wins.
                let opening = open();
                tokio::pin!(opening);
                let mut started = false;
                let settled = tokio::select! {
                    biased;
                    _ = &mut shutdown => None,
                    result = poll_fn(|cx| {
                        started = true;
                        opening.as_mut().poll(cx)
                    }) => Some(result),
                };
                let (result, stopping) = match settled {
                    Some(result) => (result, false),
                    None if started => (opening.await, true),
                    None => break,
                };
                match result {
                    Ok(session) => {
                        let expires = Instant::now() + WORKFLOW_LIMIT;
                        let phase = if stopping { Phase::Diagnosing } else {
                            let mut snapshot = diagnostic_status(self.service.status(
                                self.connected(), self.head_ready(), self.admission_ready(),
                            ));
                            snapshot["coordination"] = self.store.repair_queue_observation().unwrap_or(Value::Null);
                            Phase::DiagnosisQueued(session.diagnosis_prompt(&snapshot))
                        };
                        active = Some(Active {
                            session, opened_at: request.sent, source: request.input,
                            expires,
                            phase, delivery: None, closing: stopping,
                        });
                    }
                    Err(error) => {
                        let cmd = prefix(&request.input);
                        let notice = match error.downcast::<UnreapedRepair>() {
                            Ok(held) => {
                                active = Some(Active {
                                    session: held.into_session(), opened_at: request.sent,
                                    source: request.input.clone(), expires: Instant::now(),
                                    phase: Phase::Diagnosing, delivery: None, closing: true,
                                });
                                format!("새 OMP 복구 세션을 열지 못했습니다. {OWNERSHIP_HELD} `{cmd} close`로 종료를 확인하세요.")
                            }
                            Err(error) => match error.downcast::<RepairStartupError>() {
                                Ok(RepairStartupError::ProjectConfig) =>
                                    "작업 폴더의 .omp/config.yml을 안전하게 읽을 수 없어 복구 세션을 시작하지 않았습니다. 설정 원본은 변경하지 않았습니다.".into(),
                                Ok(RepairStartupError::OwnerProfileConfig) =>
                                    "선택한 OMP 프로필 설정을 안전하게 사용할 수 없어 복구 세션을 시작하지 않았습니다. 설정 원본은 변경하지 않았습니다.".into(),
                                Ok(RepairStartupError::OwnerProfileNeedsMigration) =>
                                    "선택한 OMP 프로필에는 이전 형식의 저장소가 있지만 현재 설정 YAML이 없습니다. 기존 권한을 무시하지 않도록 중단했습니다. 같은 프로필로 순정 OMP의 설정 이전을 완료한 뒤 다시 시도하세요.".into(),
                                Err(_) => "새 OMP 복구 세션을 열지 못했습니다. 게이트웨이의 OMP 실행 설정과 작업 폴더를 확인하세요.".into(),
                            },
                        };
                        if !stopping {
                            tokio::select! {
                                biased;
                                _ = &mut shutdown => break,
                                receipt = self.send_repair_receipt(&request.input, &notice) => {
                                    if receipt.is_err() {
                                        eprintln!("Repair startup notice was not confirmed; it will not be replayed");
                                    }
                                },
                            }
                        }
                    }
                }
                if stopping { break; }
            }
            tokio::task::yield_now().await;
        }
        close_active(&mut active).await.context("Could not confirm that the owned OMP repair process exited during shutdown")
    }

    async fn advance_repair(
        self: &Arc<Self>, active: &mut Option<Active>, considered: &mut i64,
    ) -> Option<Opening> {
        let step = match active.as_mut().filter(|v| !v.closing) {
            // Opening, a success receipt, or native settlement may race with
            // a close. A successful empty claim check releases the next step.
            Some(current) if current.awaiting_queue_drain() => match self.store.claim_repair_after(considered) {
                Ok(Some(input)) => Step::Input(Ok(input)),
                Ok(None) => Step::QueueDrained,
                Err(error) => Step::Input(Err(error)),
            },
            Some(current) => match &mut current.delivery {
                Some(delivery) => {
                    let receipt = delivery.receipt.as_mut().unwrap();
                    tokio::select! {
                        biased;
                        // Claim contention must emerge as a result here, not a
                        // pending retry that would let the receipt win.
                        input = self.next_repair_input(considered) => Step::Input(input),
                        event = current.session.next(), if matches!(delivery.after, AfterDelivery::Recover) => Step::Native(event),
                        result = receipt => Step::Delivered(result),
                    }
                }
                None => tokio::select! {
                    biased;
                    // A native cancellation must revoke its outstanding ticket.
                    event = current.session.next() => Step::Native(event),
                    input = self.next_repair_input(considered) => Step::Input(input),
                },
            },
            None => Step::Input(self.next_repair_input(considered).await),
        };
        match step {
            Step::Input(Ok(input)) => {
                match self.handle_repair(active, input).await {
                    Ok(opening) => return opening,
                    Err(_) => eprintln!("Repair command or its delivery was not confirmed; it will not be replayed"),
                }
            }
            Step::Input(Err(error)) if Store::repair_claim_contended(&error) => sleep(CLAIM_RETRY).await,
            Step::Input(Err(_)) => {
                // This could have been a close or an ambiguous claim. Retire
                // this session, not the command reader for the entire boot.
                eprintln!("Gateway could not confirm a repair command claim; the command will not be dispatched");
                if active.as_ref().is_some_and(|current| !current.closing) {
                    self.end_repair(active, Some("OMP 복구 명령의 접수를 확인하지 못해 세션을 종료합니다.")).await;
                }
                sleep(Duration::from_secs(1)).await;
            }
            Step::Native(event) => self.repair_event(active, event).await,
            Step::Delivered(receipt) => {
                let delivery = active.as_mut().unwrap().delivery.as_mut().unwrap();
                if receipt.is_err() {
                    self.end_repair(active, None).await;
                } else {
                    delivery.receipt = None;
                }
            }
            Step::QueueDrained => {
                let current = active.as_mut().unwrap();
                if current.expires <= Instant::now() {
                    self.end_repair(active, Some(WORKFLOW_EXPIRED)).await;
                    return None;
                }
                if let Some(delivery) = current.delivery.take() {
                    if delivery.expires <= Instant::now() {
                        self.end_repair(active, None).await;
                        return None;
                    }
                    match delivery.after {
                        AfterDelivery::Recover => {
                            current.phase = Phase::Recovering;
                            if current.session.recover().await.is_err() {
                                self.end_repair(active, Some(CONNECTION_ENDED)).await;
                            }
                        }
                        AfterDelivery::Close => {
                            let source = current.source.clone();
                            if close_active(active).await.is_err() {
                                let _ = self.send_repair_receipt(&source, OWNERSHIP_HELD).await;
                            }
                        }
                    }
                } else if let Phase::DiagnosisQueued(prompt) = &current.phase {
                    if current.session.prompt(prompt).await.is_err() {
                        self.end_repair(active, Some(CONNECTION_ENDED)).await;
                    } else {
                        current.phase = Phase::Diagnosing;
                    }
                } else {
                    // Stock settled the authorized action request. This is
                    // where the host may perform the actual bounded change.
                    let report = current.session.finish_recovery();
                    self.repair_delivery(current, AfterDelivery::Close, format!("OMP 복구 결과\n\n{report}"));
                }
            }
        }
        None
    }

    async fn repair_event(self: &Arc<Self>, active: &mut Option<Active>, event: Result<RepairEvent>) {
        let current = active.as_mut().unwrap();
        match event {
            Ok(RepairEvent::Completed(text)) if matches!(current.phase, Phase::Diagnosing) => {
                let Some((recover, label, report)) = current.session.diagnosis_report(&text) else {
                    self.end_repair(active, Some("OMP 복구 진단 결과의 형식이 올바르지 않아 복구를 시작하지 않았습니다.")).await;
                    return;
                };
                let after = if recover { AfterDelivery::Recover } else { AfterDelivery::Close };
                self.repair_delivery(current, after, format!("OMP 복구 진단 — {label}\n\n{report}"));
            }
            Ok(RepairEvent::Completed(_)) => {
                current.phase = Phase::CorrectionSettled;
            }
            Ok(RepairEvent::Question(text)) => {
                let Some(expires) = current.session.dialog_deadline() else { unreachable!("native question has a ticket"); };
                match timeout_at(expires, self.send_repair_receipt(&current.source, &text)).await {
                    Ok(Ok(())) => (),
                    Ok(Err(_)) => self.end_repair(active, None).await,
                    Err(_) => self.end_repair(active, Some(DIALOG_TIMEOUT)).await,
                }
            }
            Ok(RepairEvent::Failed(message)) => self.end_repair(active, Some(message)).await,
            Err(_) | Ok(RepairEvent::Ended) => self.end_repair(active, Some(CONNECTION_ENDED)).await,
        }
    }

    fn repair_delivery(self: &Arc<Self>, current: &mut Active, after: AfterDelivery, report: String) {
        let hub = Arc::clone(self);
        let source = current.source.clone();
        current.delivery = Some(Delivery {
            after,
            expires: Instant::now() + DELIVERY_LIMIT,
            receipt: Some(Box::pin(async move { hub.send_repair_receipt(&source, &report).await })),
        });
    }

    async fn end_repair(self: &Arc<Self>, active: &mut Option<Active>, reason: Option<&str>) {
        // An outer deadline may interrupt the notice after the owned child
        // was already reaped. There is then no session left to retire.
        let Some(current) = active.as_ref() else { return; };
        let source = current.source.clone();
        // Once a host result is awaiting delivery, a communication timeout
        // says nothing new about verification itself.
        let recovering = matches!(current.phase, Phase::Recovering | Phase::CorrectionSettled) && current.delivery.is_none();
        let closed = close_active(active).await.is_ok();
        if let Some(reason) = reason {
            let mut text = reason.to_owned();
            if recovering { text.push_str(&format!("\n\n{RECOVERY_UNVERIFIED}")); }
            if !closed { text.push_str(&format!("\n\n{OWNERSHIP_HELD}")); }
            let _ = self.send_repair_receipt(&source, &text).await;
        } else {
            eprintln!("Repair session delivery was not confirmed; no replay");
        }
        if !closed { eprintln!("Could not confirm that the owned OMP repair process exited"); }
    }

    async fn next_repair_input(&self, considered: &mut i64) -> Result<Value> {
        loop {
            if let Some(input) = self.store.claim_repair_after(considered)? { return Ok(input); }
            self.store.repair_notified().await;
        }
    }

    async fn verify_repair_route(&self, route: &Value) -> Result<()> {
        timeout(Duration::from_secs(10), self.adapters.effect("assertRoute", std::slice::from_ref(route))).await??;
        Ok(())
    }

    async fn handle_repair(
        self: &Arc<Self>, active: &mut Option<Active>, input: Value,
    ) -> Result<Option<Opening>> {
        // Slack preserves fractional milliseconds. Compare its clock at the
        // same millisecond granularity as the other native freshness checks.
        let Some(sent) = input["receivedAt"].as_f64().map(|ts| ts.floor() as i64) else { return Ok(None) };
        let raw = input.get("routingText").unwrap_or(&input["text"]).as_str().unwrap_or_default();
        let Some(action) = command(raw) else { return Ok(None) };
        // This is a fresh-at-admission owner command, durably tied to the same
        // physical route and no older than the opener. Fence locally even if
        // it waited in the queue or the platform can no longer be reached.
        let bound = active.as_ref().is_some_and(|current| current.source["route"] == input["route"] && sent >= current.opened_at);
        if bound && matches!(action, Command::Close) {
            let text = if close_active(active).await.is_ok() {
                "OMP 복구 세션을 닫았습니다. 진행된 작업은 자동으로 되돌리지 않습니다."
            } else {
                OWNERSHIP_HELD
            };
            return self.send_repair_receipt(&input, text).await.map(|()| None);
        }
        if !crate::commands::fresh_repair(sent) { return Ok(None); }
        if matches!(action, Command::Open) && active.is_none() {
            self.verify_repair_route(&input["route"]).await?;
            if !crate::commands::fresh_repair(sent) { return Ok(None); }
            return Ok(Some(Opening { input, sent }));
        }
        let cmd = prefix(&input);
        let text = if matches!(action, Command::Unsupported) {
            format!("복구 세션은 별도 작업 요청을 받지 않습니다. 진단을 시작하려면 `{cmd}`만 보내세요.")
        } else if matches!(action, Command::Open) {
            match active {
                None => unreachable!("a fresh open on an idle reader must return an opening request"),
                Some(current) if current.source["route"] == input["route"] && current.closing =>
                    format!("이전 OMP 세션의 종료를 확인하지 못했습니다. `{cmd} close`로 종료를 확인하세요."),
                Some(current) if current.source["route"] == input["route"] =>
                    format!("이미 이 대화에 OMP 복구 세션이 열려 있습니다. 중단하려면 `{cmd} close`를 보내세요."),
                Some(_) => "다른 대화에서 복구 세션을 사용 중입니다. 그 세션을 먼저 닫아야 합니다.".into(),
            }
        } else if let Some(current) = active.as_mut().filter(|_| bound) {
            match action {
                _ if current.closing => format!("종료를 확인하기 전에는 새 지시나 승인을 전달하지 않습니다. `{cmd} close`를 사용하세요."),
                Command::Answer(ticket, value) => {
                    if current.delivery.is_none() && matches!(current.phase, Phase::Diagnosing | Phase::Recovering) {
                        self.verify_repair_route(&input["route"]).await?;
                        if !crate::commands::fresh_repair(sent) || Instant::now() >= current.deadline().0 { return Ok(None); }
                        if current.session.answer(ticket, value).await.is_ok() { return Ok(None); }
                        if !current.session.connected() {
                            self.end_repair(active, Some(CONNECTION_ENDED)).await;
                            return Ok(None);
                        }
                    }
                    format!("응답을 확인하지 못했습니다. 이 세션의 현재 요청 번호와 제시된 선택지를 확인하세요 (`{cmd} answer <번호> <응답>`).")
                }
                Command::InvalidAnswer => format!("현재 질문에 `{cmd} answer <번호> <응답>`으로 답하세요."),
                Command::Open | Command::Unsupported | Command::Close => unreachable!(),
            }
        } else {
            format!("이 대화에 연결된 복구 세션이 없습니다. `{cmd}`로 새 세션을 여세요.")
        };
        self.send_repair_receipt(&input, &text).await.map(|()| None)
    }
}

#[cfg(test)]
#[test]
fn diagnosis_snapshot_copies_only_allowed_status_values() {
    let status = diagnostic_status(Ok(json!({
        "gateway": {"ready": true, "admissionReady": true, "stopping": false, "pendingEvents": 3, "pid": 12},
        "head": {"connected": false, "ready": false, "error": "private account error",
            "socketPath": "/private/socket", "hibernation": {"stage": "sleeping", "sessionId": "private"},
            "initialization": {"state":"blocked", "detail":"private"}},
        "superkit": {"logPath": "/private/log"},
    })));
    assert_eq!(status, json!({
        "statusAvailable": true,
        "gateway": {"ready": true, "admissionReady": true, "stopping": false, "pendingEvents": 3},
        "head": {"connected": false, "ready": false, "hasError": true, "hibernationStage": "sleeping", "initializationState": "blocked"},
    }));
    let bad = diagnostic_status(Ok(json!({"gateway":{"pendingEvents":"secret"},"head":{
        "hibernation":{"stage":"private"}, "initialization":{"state":"private"},
    }})));
    assert_eq!(bad["head"]["hibernationStage"], Value::Null);
    assert_eq!(bad["head"]["initializationState"], Value::Null);
    assert_eq!(bad["gateway"]["pendingEvents"], Value::Null);
    assert_eq!(diagnostic_status(Err(anyhow::anyhow!("private error"))), json!({"statusAvailable": false}));
}

#[cfg(test)]
mod control_tests;
