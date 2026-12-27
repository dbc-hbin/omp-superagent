use std::{fs, io, path::PathBuf};

pub(crate) struct Temp(pub(crate) PathBuf);

impl Temp {
    pub(crate) fn create(prefix: &str) -> io::Result<Self> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!(
                "Could not remove Gateway test directory {}: {error}",
                self.0.display()
            );
        }
    }
}
