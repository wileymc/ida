use super::*;
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use rand::{rngs::OsRng, RngCore};

// Bind encrypted credentials to both their provider and their mailbox. The key
// is shared with other integrations, but ciphertext cannot be transplanted.
pub(super) struct CredentialCipher(Aes256Gcm);

impl CredentialCipher {
    pub fn from_env() -> Result<Self, AuthError> {
        let encoded = std::env::var("INTEGRATION_CREDENTIALS_KEY").unwrap_or_default();
        let key = base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .map_err(|_| config_error())?;
        Self::from_key(&key)
    }

    fn from_key(key: &[u8]) -> Result<Self, AuthError> {
        Aes256Gcm::new_from_slice(key)
            .map(Self)
            .map_err(|_| config_error())
    }

    pub fn seal(&self, mailbox: &str, value: &str) -> Result<Vec<u8>, AuthError> {
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let aad = format!("ida:gmail:v1:{mailbox}");
        let ciphertext = self
            .0
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: value.as_bytes(),
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| config_error())?;
        Ok([&[1], nonce.as_slice(), ciphertext.as_slice()].concat())
    }

    pub fn open(&self, mailbox: &str, value: &[u8]) -> Result<String, AuthError> {
        if value.len() < 29 || value[0] != 1 {
            return Err(config_error());
        }
        let aad = format!("ida:gmail:v1:{mailbox}");
        let nonce: [u8; 12] = value[1..13].try_into().map_err(|_| config_error())?;
        let bytes = self
            .0
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &value[13..],
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| config_error())?;
        String::from_utf8(bytes).map_err(|_| config_error())
    }
}

fn config_error() -> AuthError {
    AuthError { error: "server_config".into(), message: "Background email credential encryption is unavailable. Configure INTEGRATION_CREDENTIALS_KEY with a base64-encoded 32-byte key.".into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_encrypted_and_bound_to_mailbox() {
        let cipher = CredentialCipher::from_key(&[42; 32]).unwrap();
        let mut sealed = cipher.seal("owner@test", "refresh-secret").unwrap();
        assert!(!sealed.windows(14).any(|part| part == b"refresh-secret"));
        assert_eq!(
            cipher.open("owner@test", &sealed).unwrap(),
            "refresh-secret"
        );
        assert!(cipher.open("other@test", &sealed).is_err());
        sealed[15] ^= 1;
        assert!(cipher.open("owner@test", &sealed).is_err());
        assert!(cipher.open("owner@test", &[1; 13]).is_err());
    }
}
