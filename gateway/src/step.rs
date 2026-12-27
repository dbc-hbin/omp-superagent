//! Names the failed step in a log without exposing the underlying error,
//! which can contain private paths, request URLs or provider data.

use anyhow::{Error, Result};
use std::fmt;

#[derive(Clone, Copy, Debug)]
struct Step(&'static str);

impl fmt::Display for Step {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(self.0)
    }
}

pub(crate) trait AtStep {
    /// Record a fixed step name. The innermost, most specific name wins.
    fn at_step(self, name: &'static str) -> Self;
}

impl<T> AtStep for Result<T> {
    fn at_step(self, name: &'static str) -> Self {
        self.map_err(|error| {
            if error.is::<Step>() { error } else { error.context(Step(name)) }
        })
    }
}

/// Only names written in this source tree are ever returned.
pub fn failed_step(error: &Error) -> &'static str {
    error.downcast_ref::<Step>().map_or("unidentified", |step| step.0)
}

#[cfg(test)]
mod tests {
    use anyhow::Context as _;

    use super::*;
    use crate::adapter::EffectError;

    #[test]
    fn names_the_innermost_step_and_never_the_private_error() {
        let private = || Err::<(), _>(anyhow::anyhow!("https://example.invalid/bot-token"));
        assert_eq!(failed_step(&private().unwrap_err()), "unidentified");
        let error = private().context("another private detail")
            .at_step("HEAD readiness").at_step("Gateway startup").unwrap_err();
        assert_eq!(failed_step(&error), "HEAD readiness");

        // A refusal keeps the type that decides whether supervision resumes.
        let refused = Err::<(), _>(EffectError::rejected("busy").into())
            .at_step("coordinator shutdown").unwrap_err();
        assert_eq!(refused.downcast_ref::<EffectError>().unwrap().certainty, "rejected");
        assert_eq!(failed_step(&refused), "coordinator shutdown");
    }
}
