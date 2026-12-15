use std::collections::BTreeMap;
use std::path::PathBuf;

use crate::{Failure, Result};

pub struct Flags(BTreeMap<String, Vec<String>>);

impl Flags {
    pub fn parse(mut args: impl Iterator<Item = String>) -> Result<Self> {
        let mut flags = BTreeMap::<_, Vec<_>>::new();
        while let Some(name) = args.next() {
            let Some(name) = name.strip_prefix("--") else {
                return Err(Failure::usage("expected a named option"));
            };
            let value = match name {
                "view" | "control" | "approve" | "bot" | "follow" | "writer-stopped" => {
                    String::new()
                }
                _ => args
                    .next()
                    .ok_or_else(|| Failure::usage("option needs a value"))?,
            };
            flags.entry(name.to_owned()).or_default().push(value);
        }
        Ok(Self(flags))
    }

    pub fn many(&mut self, name: &str) -> Vec<String> {
        self.0.remove(name).unwrap_or_default()
    }

    pub fn optional(&mut self, name: &str) -> Result<Option<String>> {
        let mut values = self.many(name);
        if values.len() > 1 {
            return Err(Failure::usage(format!("duplicate --{name}")));
        }
        Ok(values.pop())
    }

    pub fn required(&mut self, name: &str) -> Result<String> {
        self.optional(name)?
            .ok_or_else(|| Failure::usage(format!("missing --{name}")))
    }

    pub fn path(&mut self, name: &str) -> Result<PathBuf> {
        self.required(name).map(PathBuf::from)
    }

    pub fn default(&mut self, name: &str, value: &str) -> Result<String> {
        Ok(self.optional(name)?.unwrap_or_else(|| value.into()))
    }

    pub fn number(&mut self, name: &str) -> Result<u64> {
        self.required(name)?
            .parse()
            .map_err(|_| Failure::usage(format!("invalid --{name}")))
    }

    pub fn number_or(&mut self, name: &str, value: u64) -> Result<u64> {
        match self.optional(name)? {
            Some(value) => value
                .parse()
                .map_err(|_| Failure::usage(format!("invalid --{name}"))),
            None => Ok(value),
        }
    }

    pub fn flag(&mut self, name: &str) -> Result<bool> {
        Ok(self.optional(name)?.is_some())
    }

    pub fn finish(self) -> Result<()> {
        if !self.0.is_empty() {
            return Err(Failure::usage("unexpected option for this command"));
        }
        Ok(())
    }
}
