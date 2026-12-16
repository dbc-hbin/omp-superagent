use anyhow::Result;
use serde_json::{Value, json};
use tokio::{task::JoinHandle, time::Instant};

use super::Lifecycle;

#[derive(Default)]
pub(super) struct Maintenance {
    next: Option<Instant>,
    task: Option<JoinHandle<()>>,
    pub status: Option<Value>,
}

impl Lifecycle {
    pub(super) fn schedule_maintenance(&self) -> Result<()> {
        let Some(superkit) = self.0.superkit.get().filter(|superkit| superkit.can_update()) else {
            return Ok(());
        };
        let mut maintenance = self
            .0
            .maintenance
            .lock()
            .map_err(|_| anyhow::anyhow!("Superkit maintenance is unavailable"))?;
        let now = Instant::now();
        if *self.0.closing.borrow()
            || maintenance.next.is_some_and(|next| now < next)
            || maintenance
                .task
                .as_ref()
                .is_some_and(|task| !task.is_finished())
        {
            return Ok(());
        }
        maintenance.next = Some(now + superkit.interval);
        if let Some(status) = maintenance.status.as_mut() {
            status["updating"] = json!(true);
        }
        let owner = self.clone();
        maintenance.task = Some(tokio::spawn(async move {
            let Some(superkit) = owner.0.superkit.get() else {
                return;
            };
            let update = superkit.update(&owner.0.config, owner.shutdown_requested()).await;
            let result = superkit.status();
            if update.is_err() || result.is_err() {
                eprintln!("Managed Superkit update or status failed; inspect private package state");
            }
            match owner.0.maintenance.lock() {
                Ok(mut maintenance) => {
                    if let Ok(status) = result {
                        maintenance.status = Some(status);
                    }
                    if let Some(status) = maintenance.status.as_mut() {
                        status["updating"] = json!(false);
                        if update.is_err() && status["error"].is_null() {
                            status["error"] = json!("Managed Superkit update failed");
                        }
                    }
                }
                Err(_) => eprintln!("Superkit maintenance state is unavailable"),
            }
        }));
        Ok(())
    }

    pub async fn wait_maintenance(&self) {
        let task = match self.0.maintenance.lock() {
            Ok(mut maintenance) => maintenance.task.take(),
            Err(_) => {
                eprintln!("Superkit maintenance state is unavailable");
                return;
            }
        };
        if let Some(task) = task
            && task.await.is_err()
        {
            eprintln!("Superkit maintenance task did not finish normally");
        }
    }
}
