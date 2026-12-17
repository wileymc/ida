use serde::{Deserialize, Serialize};

pub fn account_person_link_id(vault_id: &str, account_id: &str, person_id: &str) -> String {
    format!("account_person:{vault_id}:{account_id}:{person_id}")
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSpeakerPerson {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
}

impl NewSpeakerPerson {
    pub fn normalize(&mut self) -> Result<String, &'static str> {
        self.id = uuid::Uuid::parse_str(&self.id)
            .map_err(|_| "Invalid person identifier.")?
            .to_string();
        self.name = self.name.trim().to_owned();
        if self.name.is_empty()
            || self.name.chars().count() > 200
            || self.name.chars().any(char::is_control)
        {
            return Err("Enter a name of at most 200 characters.");
        }
        self.email = self
            .email
            .take()
            .map(|email| email.trim().to_lowercase())
            .filter(|email| !email.is_empty());
        if let Some(email) = &self.email {
            let valid = email.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty() && domain.contains('.') && !domain.contains('@')
            });
            if !valid
                || email.len() > 254
                || email
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control() || "<>\"(),;:".contains(c))
            {
                return Err("Enter a valid email address.");
            }
        }
        // People use a unique canonical key even when no email is available.
        Ok(self
            .email
            .clone()
            .unwrap_or_else(|| format!("contact:{}", self.id)))
    }
}
