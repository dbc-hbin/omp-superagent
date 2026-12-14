use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use tokio::{
    sync::oneshot,
    task::JoinHandle,
    time,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use super::State;
use super::dispatch::{Dispatcher, intake_queue};
use super::{login, socket};

pub(super) struct Task {
    cancel: CancellationToken,
    handle: JoinHandle<()>,
    releases: Option<JoinHandle<()>>,
    dashboard: Option<JoinHandle<()>>,
    release_posts: TaskTracker,
}

impl Drop for Task {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Task {
    pub async fn start(state: Arc<State>) -> Result<Self> {
        let shard = login::shard(&state).await?;
        let backlog = state.ctx.discord_intake().last()?;
        let (started, startup) = oneshot::channel();
        let cancel = CancellationToken::new();
        let child = cancel.clone();
        let releases = Arc::clone(&state);
        let dashboard = Arc::clone(&state);
        let release_posts = state.releases.posts.clone();
        release_posts.reopen();
        let handle = tokio::spawn(async move {
            let interactions = TaskTracker::new();
            let (ready, admission) = oneshot::channel();
            // Owner markers point at committed rows. Only live effects still
            // require the volatile queue; the socket never waits for REST.
            let (incoming, ordered) = intake_queue();
            let intake_state = Arc::clone(&state);
            let intake_cancel = child.clone();
            let intake = tokio::spawn(async move {
                tokio::select! {
                    biased;
                    () = intake_cancel.cancelled() => (),
                    () = ordered.run(&intake_state, ready, backlog) => (),
                }
            });
            let dispatcher = Dispatcher::new(state, incoming, interactions.clone(), child.clone());
            if let Err(error) = socket::run(&dispatcher, shard, Some(started), admission, &child).await {
                eprintln!("Discord Gateway stopped: {error}");
            }
            child.cancel();
            if intake.await.is_err() {
                eprintln!("Discord ordered intake stopped unexpectedly");
            }
            interactions.close();
            interactions.wait().await;
        });
        let mut task = Self { cancel, handle, releases: None, dashboard: None, release_posts };
        match time::timeout(Duration::from_secs(45), startup).await {
            Ok(Ok(Ok(()))) => {
                task.dashboard = Some(tokio::spawn(dashboard.poll_dashboard(task.cancel.clone())));
                let cancel = task.cancel.clone();
                task.releases = Some(tokio::spawn(async move {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => (),
                        () = async {
                            match time::timeout(Duration::from_secs(45), releases.reconcile_command_menu()).await {
                                Ok(Ok(())) => (),
                                Ok(Err(error)) => eprintln!("Discord command menu was not reconciled: {error}"),
                                Err(_) => eprintln!("Discord command menu reconciliation timed out; inspect discord-commands before retrying"),
                            }
                            if releases.releases.has_source() { releases.poll_releases().await; }
                        } => (),
                    }
                }));
                Ok(task)
            }
            Ok(Ok(Err(error))) => {
                task.stop().await;
                Err(error)
            }
            Ok(Err(_)) => {
                task.stop().await;
                anyhow::bail!("Discord Gateway closed before authentication")
            }
            Err(_) => {
                task.stop().await;
                anyhow::bail!("Discord Gateway authentication timed out")
            }
        }
    }

    pub async fn stop(mut self) {
        self.cancel.cancel();
        if (&mut self.handle).await.is_err() {
            eprintln!("Discord socket task stopped unexpectedly");
        }
        if let Some(releases) = self.releases.take()
            && releases.await.is_err()
        {
            eprintln!("Discord release check task stopped unexpectedly");
        }
        if let Some(dashboard) = self.dashboard.take()
            && dashboard.await.is_err()
        {
            eprintln!("Discord dashboard task stopped unexpectedly");
        }
        // The cancelled producers cannot start another POST. Keep verified
        // receipts that are still being read or recorded across this stop.
        self.release_posts.close();
        self.release_posts.wait().await;
    }
}
