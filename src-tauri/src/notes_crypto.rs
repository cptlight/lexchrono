use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine as _,
};
use rand::{rngs::OsRng, RngCore};

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const SALT_LEN: usize = 16;

/// Argon2 memory (KiB), iterations and parallelism as required by the blueprint.
const ARGON2_MEMORY_KIB: u32 = 19_456;
const ARGON2_ITERATIONS: u32 = 2;
const ARGON2_PARALLELISM: u32 = 1;

/// Derive a 32-byte AES key from the passphrase.
///
/// The salt is the raw bytes of the 22-character base64url salt string stored
/// in `localStorage` by the frontend. `hash_password_into` is used directly (no
/// `SaltString`/PHC-string serialization) so a malformed salt can only produce
/// an error, never a panic.
fn derive_key(passphrase: &str, salt_b64: &str) -> Result<[u8; KEY_LEN], String> {
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(KEY_LEN),
    )
    .map_err(|e| e.to_string())?;
    let hasher = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);

    let mut key = [0u8; KEY_LEN];
    hasher
        .hash_password_into(passphrase.as_bytes(), salt_b64.as_bytes(), &mut key)
        .map_err(|e| e.to_string())?;
    Ok(key)
}

fn decode_b64(value: &str) -> Result<Vec<u8>, String> {
    let trimmed = value.trim();
    STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .map_err(|_| "invalid base64".to_string())
}

#[tauri::command]
pub fn encrypt_notes(
    passphrase: String,
    plaintext: String,
    salt_b64: String,
) -> Result<(String, String), String> {
    let key = derive_key(&passphrase, &salt_b64)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;

    let mut iv = [0u8; IV_LEN];
    OsRng.fill_bytes(&mut iv);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&iv), plaintext.as_bytes())
        .map_err(|e| e.to_string())?;

    Ok((STANDARD.encode(ciphertext), STANDARD.encode(iv)))
}

#[tauri::command]
pub fn decrypt_notes(
    passphrase: String,
    ciphertext_b64: String,
    iv_b64: String,
    salt_b64: String,
) -> Result<String, String> {
    let key = derive_key(&passphrase, &salt_b64)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;

    let iv = decode_b64(&iv_b64)?;
    if iv.len() != IV_LEN {
        return Err("invalid IV".to_string());
    }
    let ciphertext = decode_b64(&ciphertext_b64)?;

    let plaintext = cipher
        .decrypt(Nonce::from_slice(&iv), ciphertext.as_ref())
        .map_err(|_| "wrong passphrase".to_string())?;

    String::from_utf8(plaintext).map_err(|_| "decrypted notes are not valid UTF-8".to_string())
}

/// Generate a fresh 16-byte salt encoded as 22-character base64 (standard
/// alphabet, no padding) — the exact shape Argon2 gets as raw salt bytes.
#[tauri::command]
pub fn new_salt() -> String {
    let mut salt = [0u8; SALT_LEN];
    OsRng.fill_bytes(&mut salt);
    STANDARD_NO_PAD.encode(salt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_round_trip_and_wrong_passphrase() {
        let salt = new_salt();
        let (ciphertext, iv) =
            encrypt_notes("correct horse".into(), "privileged notes".into(), salt.clone())
                .expect("encrypt");

        // Ciphertext is base64, not plaintext.
        assert!(!ciphertext.contains("privileged"));
        assert!(!ciphertext.is_empty());
        assert!(!iv.is_empty());

        let decrypted =
            decrypt_notes("correct horse".into(), ciphertext.clone(), iv.clone(), salt.clone())
                .expect("decrypt");
        assert_eq!(decrypted, "privileged notes");

        let wrong =
            decrypt_notes("wrong passphrase".into(), ciphertext, iv, salt).expect_err("must fail");
        assert_eq!(wrong, "wrong passphrase");
    }

    #[test]
    fn salt_is_22_char_unpadded_base64() {
        let salt = new_salt();
        assert_eq!(salt.len(), 22);
        assert!(!salt.contains('='));
        assert_ne!(new_salt(), new_salt(), "salts must be random");
    }

    #[test]
    fn every_encryption_uses_a_fresh_iv() {
        let salt = new_salt();
        let (first_ct, first_iv) =
            encrypt_notes("p".into(), "same plaintext".into(), salt.clone()).expect("encrypt 1");
        let (second_ct, second_iv) =
            encrypt_notes("p".into(), "same plaintext".into(), salt).expect("encrypt 2");
        assert_ne!(first_iv, second_iv);
        assert_ne!(first_ct, second_ct);
    }
}
