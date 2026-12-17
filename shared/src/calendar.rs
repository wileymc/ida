use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CalendarAttendee {
    pub email: String,
    pub display_name: Option<String>,
    pub response_status: Option<String>,
    pub is_self: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CalendarEvent {
    pub id: String,
    pub summary: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub recurring_event_id: Option<String>,
    pub start: String,
    pub end: String,
    pub html_link: String,
    pub hangout_link: Option<String>,
    pub attendees: Vec<CalendarAttendee>,
    #[serde(default)]
    pub attendees_omitted: bool,
}

pub const MAX_CALENDAR_ATTENDEES: usize = 25;

#[derive(Debug, Deserialize, Clone)]
pub struct GoogleCalendarResponse {
    #[serde(default)]
    pub items: Vec<GoogleCalendarItem>,
    #[serde(default, rename = "nextPageToken")]
    pub next_page_token: Option<String>,
    #[serde(default, rename = "nextSyncToken")]
    pub next_sync_token: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct GoogleCalendarItem {
    pub id: String,
    pub summary: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(rename = "recurringEventId")]
    pub recurring_event_id: Option<String>,
    #[serde(rename = "htmlLink")]
    pub html_link: Option<String>,
    pub start: Option<GoogleDateTime>,
    pub end: Option<GoogleDateTime>,
    #[serde(rename = "hangoutLink")]
    pub hangout_link: Option<String>,
    #[serde(rename = "conferenceData")]
    pub conference_data: Option<ConferenceData>,
    #[serde(rename = "eventType")]
    pub event_type: Option<String>,
    #[serde(rename = "attendeesOmitted")]
    pub attendees_omitted: Option<bool>,
    #[serde(default)]
    pub attendees: Vec<GoogleAttendee>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct GoogleAttendee {
    pub email: String,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    #[serde(rename = "responseStatus")]
    pub response_status: Option<String>,
    #[serde(rename = "self")]
    pub is_self: Option<bool>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct GoogleDateTime {
    #[serde(rename = "dateTime")]
    pub date_time: Option<String>,
    pub date: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ConferenceData {
    #[serde(rename = "entryPoints")]
    pub entry_points: Option<Vec<EntryPoint>>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct EntryPoint {
    #[serde(rename = "entryPointType")]
    pub entry_point_type: Option<String>,
    pub uri: Option<String>,
}

pub fn parse_calendar_datetime(value: Option<&GoogleDateTime>) -> String {
    value
        .and_then(|date| date.date_time.clone().or_else(|| date.date.clone()))
        .unwrap_or_else(|| "Unknown".to_string())
}

pub fn extract_meeting_link(item: &GoogleCalendarItem) -> Option<String> {
    item.hangout_link.clone().or_else(|| {
        item.conference_data
            .as_ref()
            .and_then(|conference| conference.entry_points.as_ref())
            .and_then(|entries| {
                entries
                    .iter()
                    .find(|entry| entry.entry_point_type.as_deref() == Some("video"))
                    .and_then(|entry| entry.uri.clone())
            })
    })
}

pub fn map_google_calendar_event(item: GoogleCalendarItem) -> CalendarEvent {
    let meeting_link = extract_meeting_link(&item);

    CalendarEvent {
        id: item.id,
        summary: item.summary.unwrap_or_else(|| "(No title)".to_string()),
        status: item.status,
        recurring_event_id: item.recurring_event_id,
        start: parse_calendar_datetime(item.start.as_ref()),
        end: parse_calendar_datetime(item.end.as_ref()),
        html_link: item.html_link.unwrap_or_default(),
        hangout_link: meeting_link,
        attendees: item
            .attendees
            .iter()
            .map(|attendee| CalendarAttendee {
                email: attendee.email.clone(),
                display_name: attendee.display_name.clone(),
                response_status: attendee.response_status.clone(),
                is_self: attendee.is_self.unwrap_or(false),
            })
            .collect(),
        attendees_omitted: item.attendees_omitted.unwrap_or(false),
    }
}
