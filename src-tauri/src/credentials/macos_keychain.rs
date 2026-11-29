//! macOS Keychain-backed credential storage.
//!
//! Every key lives in one generic-password item, service `NexQPlus:vault`,
//! account `vault`: a JSON object of provider → key, read once per run and
//! kept in memory. A self-built app is ad-hoc signed, so each rebuild is a
//! new app to the keychain, which asks for the login password once for every
//! item the app reads: one item, one prompt per build. Uses the Security
//! framework directly, so secrets never appear on a command line.
//!
//! Items from before the vault (service `NexQPlus:{provider}`, account
//! `{provider}`, the naming the Windows backend keeps; see `SERVICE_PREFIX`)
//! are copied in the first time they are read, and removed then and whenever
//! that key is changed or deleted. A provider in the vault is answered from
//! it, and a deleted key stays there as an empty string, so an old item that
//! could not be removed never brings it back.

use std::collections::{BTreeMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

/// `errSecItemNotFound`.
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
/// `errSecUserCanceled`: the user cancelled the keychain prompt.
const ERR_SEC_USER_CANCELED: i32 = -128;
/// `errSecAuthFailed`: the user didn't allow access (wrong or no password).
const ERR_SEC_AUTH_FAILED: i32 = -25293;

const VAULT_ACCOUNT: &str = "vault";
const READ_FAILURE_COOLDOWN: Duration = Duration::from_secs(60);

fn service_name(account: &str) -> String {
    format!("{}{}", super::SERVICE_PREFIX, account)
}

/// A failed read of an item. `refused` when the user turned the keychain
/// prompt down, the one failure worth not asking about again right away.
#[derive(Debug, Clone, PartialEq)]
struct ItemError {
    message: String,
    refused: bool,
}

impl ItemError {
    fn other(message: impl Into<String>) -> Self {
        Self { message: message.into(), refused: false }
    }
}

/// Generic-password items by account: the login keychain, or a map in tests.
trait Items {
    fn get(&self, account: &str) -> Result<Option<Vec<u8>>, ItemError>;
    fn set(&self, account: &str, data: &[u8]) -> Result<(), String>;
    /// Removing a missing item is not an error.
    fn remove(&self, account: &str) -> Result<(), String>;
}

struct Keychain;

impl Items for Keychain {
    fn get(&self, account: &str) -> Result<Option<Vec<u8>>, ItemError> {
        match get_generic_password(&service_name(account), account) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(ItemError {
                message: format!("Keychain read failed for {}: {}", account, e),
                refused: matches!(e.code(), ERR_SEC_USER_CANCELED | ERR_SEC_AUTH_FAILED),
            }),
        }
    }

    fn set(&self, account: &str, data: &[u8]) -> Result<(), String> {
        set_generic_password(&service_name(account), account, data)
            .map_err(|e| format!("Keychain write failed for {}: {}", account, e))
    }

    fn remove(&self, account: &str) -> Result<(), String> {
        match delete_generic_password(&service_name(account), account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(format!("Keychain delete failed for {}: {}", account, e)),
        }
    }
}

/// What this run knows: the vault's keys, and the providers that have no
/// item from before the vault either.
#[derive(Default)]
struct Known {
    keys: BTreeMap<String, String>,
    absent: HashSet<String>,
}

struct ReadFailure {
    error: String,
    retry_at: Instant,
}

#[derive(Clone, Copy)]
enum ReadMode {
    /// Reads that run on their own (question detection, translation): they
    /// don't ask again while a refusal cools down.
    Background,
    /// Something the user just did (saving a key, starting a meeting): it
    /// may ask again even right after a refusal.
    UserAction,
}

struct Cache {
    known: Option<Known>,
    read_failures: BTreeMap<String, ReadFailure>,
}

struct Vault<I> {
    items: I,
    cache: Mutex<Cache>,
}

static VAULT: Vault<Keychain> = Vault::new(Keychain);

impl<I: Items> Vault<I> {
    const fn new(items: I) -> Self {
        Self {
            items,
            cache: Mutex::new(Cache { known: None, read_failures: BTreeMap::new() }),
        }
    }

    /// Runs `f` on what is known, reading the vault first if this run hasn't
    /// (the lock serializes both the prompt and its result).
    fn with_known<T>(
        &self,
        mode: ReadMode,
        f: impl FnOnce(&I, &mut Known, &mut BTreeMap<String, ReadFailure>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.cache.lock().map_err(|_| "Keychain cache lock poisoned".to_string())?;
        let Cache { known, read_failures } = &mut *guard;
        if known.is_none() {
            let keys = Self::read_item(read_failures, VAULT_ACCOUNT, mode, || {
                match self.items.get(VAULT_ACCOUNT)? {
                    Some(bytes) => serde_json::from_slice(&bytes)
                        .map_err(|_| ItemError::other("The keychain vault is not valid JSON")),
                    None => Ok(BTreeMap::new()),
                }
            })?;
            *known = Some(Known { keys, absent: HashSet::new() });
        }
        f(&self.items, known.as_mut().expect("read above"), read_failures)
    }

    /// After the user turns a prompt down, background reads give the same
    /// answer until the cooldown ends instead of asking again. Other errors
    /// (a locked keychain that can't prompt, say) are retried every time,
    /// and a user action always asks.
    fn read_item<T>(
        read_failures: &mut BTreeMap<String, ReadFailure>,
        account: &str,
        mode: ReadMode,
        read: impl FnOnce() -> Result<T, ItemError>,
    ) -> Result<T, String> {
        if matches!(mode, ReadMode::Background) {
            if let Some(failure) = read_failures.get(account).filter(|failure| Instant::now() < failure.retry_at) {
                return Err(failure.error.clone());
            }
        }
        match read() {
            Ok(value) => {
                read_failures.remove(account);
                Ok(value)
            }
            Err(error) => {
                if error.refused {
                    read_failures.insert(account.to_string(), ReadFailure {
                        error: error.message.clone(),
                        retry_at: Instant::now() + READ_FAILURE_COOLDOWN,
                    });
                } else {
                    read_failures.remove(account);
                }
                Err(error.message)
            }
        }
    }

    /// Saves the vault with `provider` set to `key` (empty: deleted).
    fn put(items: &I, known: &mut Known, provider: &str, key: &str) -> Result<(), String> {
        let mut keys = known.keys.clone();
        keys.insert(provider.to_string(), key.to_string());
        let json = serde_json::to_vec(&keys).map_err(|e| format!("Keychain vault: {}", e))?;
        items.set(VAULT_ACCOUNT, &json)?;
        known.keys = keys;
        Ok(())
    }

    /// Removes the item `provider`'s key had before the vault, if any (the
    /// vault holds the key, so failing only leaves a stale copy behind).
    fn remove_old(items: &I, known: &mut Known, provider: &str) {
        if known.absent.contains(provider) {
            return;
        }
        match items.remove(provider) {
            Ok(()) => {
                known.absent.insert(provider.to_string());
            }
            Err(e) => log::warn!("Could not remove the old keychain item of {}: {}", provider, e),
        }
    }

    fn write(&self, provider: &str, key: &str) -> Result<(), String> {
        self.with_known(ReadMode::UserAction, |items, known, read_failures| {
            Self::put(items, known, provider, key)?;
            read_failures.remove(provider);
            Self::remove_old(items, known, provider);
            Ok(())
        })
    }

    fn read(&self, provider: &str) -> Result<Option<String>, String> {
        self.read_with_mode(provider, ReadMode::Background)
    }

    fn read_with_mode(&self, provider: &str, mode: ReadMode) -> Result<Option<String>, String> {
        self.with_known(mode, |items, known, read_failures| {
            if let Some(key) = known.keys.get(provider) {
                return Ok(Some(key.clone()).filter(|k| !k.is_empty()));
            }
            if known.absent.contains(provider) {
                return Ok(None);
            }
            let Some(key) = Self::read_item(read_failures, provider, mode, || {
                items.get(provider)?
                    .map(|bytes| String::from_utf8(bytes)
                        .map_err(|_| ItemError::other(format!("Keychain item for {provider} is not valid UTF-8"))))
                    .transpose()
            })? else {
                known.absent.insert(provider.to_string());
                return Ok(None);
            };
            if key.is_empty() {
                return Ok(None);
            }
            match Self::put(items, known, provider, &key) {
                Ok(()) => Self::remove_old(items, known, provider),
                Err(e) => log::warn!("Could not move the {} key into the keychain vault: {}", provider, e),
            }
            Ok(Some(key))
        })
    }

    /// Deleting a missing key is not an error.
    fn delete(&self, provider: &str) -> Result<(), String> {
        self.with_known(ReadMode::UserAction, |items, known, read_failures| {
            if !known.keys.get(provider).is_some_and(|k| k.is_empty()) {
                Self::put(items, known, provider, "")?;
            }
            read_failures.remove(provider);
            Self::remove_old(items, known, provider);
            Ok(())
        })
    }
}

/// Write (or update) a credential.
pub fn credential_write(provider: &str, key: &str) -> Result<(), String> {
    VAULT.write(provider, key)
}

/// Read a credential. Returns None if it does not exist.
pub fn credential_read(provider: &str) -> Result<Option<String>, String> {
    VAULT.read(provider)
}

/// Read a credential for something the user just did (saving a key,
/// starting a meeting): asks again even while a refusal cools down.
pub fn credential_read_interactive(provider: &str) -> Result<Option<String>, String> {
    VAULT.read_with_mode(provider, ReadMode::UserAction)
}

/// Delete a credential. Deleting a missing item is not an error.
pub fn credential_delete(provider: &str) -> Result<(), String> {
    VAULT.delete(provider)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// Items in memory, counting reads of each account.
    #[derive(Default)]
    struct Memory {
        items: RefCell<HashMap<String, Vec<u8>>>,
        reads: RefCell<HashMap<String, usize>>,
        read_errors: RefCell<HashMap<String, ItemError>>,
    }

    impl Items for Memory {
        fn get(&self, account: &str) -> Result<Option<Vec<u8>>, ItemError> {
            *self.reads.borrow_mut().entry(account.to_string()).or_default() += 1;
            if let Some(error) = self.read_errors.borrow().get(account) {
                return Err(error.clone());
            }
            Ok(self.items.borrow().get(account).cloned())
        }

        fn set(&self, account: &str, data: &[u8]) -> Result<(), String> {
            self.items.borrow_mut().insert(account.to_string(), data.to_vec());
            Ok(())
        }

        fn remove(&self, account: &str) -> Result<(), String> {
            self.items.borrow_mut().remove(account);
            Ok(())
        }
    }

    fn stored(vault: &Vault<Memory>) -> Vec<String> {
        let mut accounts: Vec<String> = vault.items.items.borrow().keys().cloned().collect();
        accounts.sort();
        accounts
    }

    fn memory(items: &[(&str, &str)]) -> Memory {
        let m = Memory::default();
        for (account, value) in items {
            m.set(account, value.as_bytes()).unwrap();
        }
        m
    }

    fn reads(vault: &Vault<Memory>, account: &str) -> usize {
        vault.items.reads.borrow().get(account).copied().unwrap_or(0)
    }

    /// The user turns the keychain prompt down.
    fn deny_read(vault: &Vault<Memory>, account: &str) {
        vault.items.read_errors.borrow_mut().insert(
            account.to_string(),
            ItemError { message: "Access denied".to_string(), refused: true },
        );
    }

    /// A read fails without the user saying no (a keychain that can't prompt).
    fn fail_read(vault: &Vault<Memory>, account: &str) {
        vault.items.read_errors.borrow_mut().insert(
            account.to_string(),
            ItemError::other("User interaction is not allowed"),
        );
    }

    #[test]
    fn a_read_error_that_is_not_a_refusal_is_retried_at_once() {
        let vault = Vault::new(memory(&[(VAULT_ACCOUNT, r#"{"soniox_us":"sx"}"#)]));
        fail_read(&vault, VAULT_ACCOUNT);
        assert!(vault.read("soniox_us").is_err());
        vault.items.read_errors.borrow_mut().remove(VAULT_ACCOUNT);

        assert_eq!(vault.read("soniox_us").unwrap().as_deref(), Some("sx"));
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 2);
    }

    #[test]
    fn starting_a_meeting_asks_again_while_a_refusal_cools_down() {
        let vault = Vault::new(memory(&[(VAULT_ACCOUNT, r#"{"soniox_us":"sx","openai":"sk-o"}"#)]));
        deny_read(&vault, VAULT_ACCOUNT);
        let denied = vault.read("openai").unwrap_err();
        vault.items.read_errors.borrow_mut().remove(VAULT_ACCOUNT);
        assert_eq!(vault.read("soniox_us"), Err(denied));

        let key = vault.read_with_mode("soniox_us", ReadMode::UserAction).unwrap();
        assert_eq!(key.as_deref(), Some("sx"));
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 2);
        // Once allowed, background reads use the vault this run has read.
        assert_eq!(vault.read("openai").unwrap().as_deref(), Some("sk-o"));
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 2);
    }

    #[test]
    fn a_denied_vault_read_is_reused_across_providers_until_the_cooldown_expires() {
        let vault = Vault::new(memory(&[(VAULT_ACCOUNT, r#"{"openai":"sk-o"}"#)]));
        deny_read(&vault, VAULT_ACCOUNT);
        let denied = vault.read("openai").unwrap_err();
        assert_eq!(vault.read("soniox_us"), Err(denied));
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 1);

        vault.items.read_errors.borrow_mut().remove(VAULT_ACCOUNT);
        vault.cache.lock().unwrap().read_failures.get_mut(VAULT_ACCOUNT).unwrap().retry_at = Instant::now();
        assert_eq!(vault.read("openai").unwrap().as_deref(), Some("sk-o"));
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 2);
    }

    #[test]
    fn a_denied_legacy_item_reads_once_and_does_not_block_other_keys() {
        let vault = Vault::new(memory(&[(VAULT_ACCOUNT, r#"{"openai":"sk-o"}"#), ("deepl", "legacy")]));
        deny_read(&vault, "deepl");
        let denied = vault.read("deepl").unwrap_err();
        assert_eq!(vault.read("openai").unwrap().as_deref(), Some("sk-o"));
        assert_eq!(vault.read("deepl"), Err(denied));
        assert_eq!(reads(&vault, "deepl"), 1);
    }

    #[test]
    fn an_explicit_write_retries_the_vault_during_the_cooldown() {
        let vault = Vault::new(memory(&[(VAULT_ACCOUNT, r#"{"openai":"sk-o"}"#)]));
        deny_read(&vault, VAULT_ACCOUNT);
        let denied = vault.read("openai").unwrap_err();
        vault.items.read_errors.borrow_mut().remove(VAULT_ACCOUNT);
        assert_eq!(vault.read("openai"), Err(denied));

        vault.write("deepl", "candidate").unwrap();
        assert_eq!(reads(&vault, VAULT_ACCOUNT), 2);
        assert_eq!(vault.read("openai").unwrap().as_deref(), Some("sk-o"));
        assert_eq!(vault.read("deepl").unwrap().as_deref(), Some("candidate"));
    }

    #[test]
    fn a_rollback_snapshot_retries_the_old_item_during_the_cooldown() {
        let vault = Vault::new(memory(&[("deepl", "previous")]));
        deny_read(&vault, "deepl");
        let denied = vault.read("deepl").unwrap_err();
        vault.items.read_errors.borrow_mut().remove("deepl");
        assert_eq!(vault.read("deepl"), Err(denied));

        let previous = vault.read_with_mode("deepl", ReadMode::UserAction).unwrap();
        assert_eq!(previous.as_deref(), Some("previous"));
        assert_eq!(reads(&vault, "deepl"), 2);
    }

    #[test]
    fn keys_from_before_the_vault_move_in_on_first_read() {
        let vault = Vault::new(memory(&[("llm:c_1", "sk-a"), ("soniox_us", "s-us")]));
        assert_eq!(vault.read("llm:c_1").unwrap().as_deref(), Some("sk-a"));
        assert_eq!(vault.read("soniox_us").unwrap().as_deref(), Some("s-us"));
        assert_eq!(vault.read("llm:c_1").unwrap().as_deref(), Some("sk-a"));
        assert_eq!(reads(&vault, "llm:c_1"), 1);
        assert_eq!(stored(&vault), ["vault"]);

        // The next run reads the vault alone.
        let items = std::mem::take(&mut *vault.items.items.borrow_mut());
        let next = Vault::new(Memory { items: RefCell::new(items), ..Memory::default() });
        assert_eq!(next.read("llm:c_1").unwrap().as_deref(), Some("sk-a"));
        assert_eq!(next.read("soniox_us").unwrap().as_deref(), Some("s-us"));
        assert_eq!((reads(&next, "vault"), reads(&next, "llm:c_1"), reads(&next, "soniox_us")), (1, 0, 0));
    }

    #[test]
    fn a_deleted_key_does_not_come_back_from_its_old_item() {
        let vault = Vault::new(memory(&[("deepgram", "dg")]));
        vault.delete("deepgram").unwrap();
        assert_eq!(stored(&vault), ["vault"]);
        assert_eq!(vault.read("deepgram").unwrap(), None);
        assert_eq!(reads(&vault, "deepgram"), 0);
        vault.write("deepgram", "dg2").unwrap();
        assert_eq!(vault.read("deepgram").unwrap().as_deref(), Some("dg2"));
    }

    #[test]
    fn a_new_key_replaces_the_old_item() {
        let vault = Vault::new(memory(&[("soniox_eu", "old")]));
        vault.write("soniox_eu", "new").unwrap();
        assert_eq!(stored(&vault), ["vault"]);
        assert_eq!(vault.read("soniox_eu").unwrap().as_deref(), Some("new"));
    }

    #[test]
    fn a_missing_key_is_looked_up_once_per_run() {
        let vault = Vault::new(Memory::default());
        assert_eq!(vault.read("groq_whisper").unwrap(), None);
        assert_eq!(vault.read("groq_whisper").unwrap(), None);
        assert_eq!(reads(&vault, "groq_whisper"), 1);
        // Nothing stored, nothing written.
        assert!(vault.items.items.borrow().is_empty());
        vault.delete("groq_whisper").unwrap();
        assert_eq!(vault.read("groq_whisper").unwrap(), None);
    }

    #[test]
    fn the_vault_is_read_once_per_run() {
        let vault = Vault::new(memory(&[("vault", r#"{"openai":"sk-o"}"#)]));
        for _ in 0..3 {
            assert_eq!(vault.read("openai").unwrap().as_deref(), Some("sk-o"));
        }
        vault.write("deepl", "d").unwrap();
        assert_eq!(reads(&vault, "vault"), 1);
        let saved: BTreeMap<String, String> =
            serde_json::from_slice(&vault.items.items.borrow()["vault"]).unwrap();
        assert_eq!(saved.len(), 2);
    }
}
